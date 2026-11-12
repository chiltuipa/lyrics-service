/**
 * The service as a function from a request to a response, with nothing in
 * it that belongs to one runtime. The Worker and the daemon both call this.
 */

import { finest } from '../providers/provider.ts';
import type { Defer, Resolver } from '../resolver/resolver.ts';
import { MAX_TRANSLATE_REQUEST_BYTES, TRANSLATE_PATH, readTranslateRequest } from '../translate/contract.ts';
import type { Translation } from '../translate/service.ts';
import { ROMANIZE_PATH, readRomanizeRequest } from '../romanize/contract.ts';
import type { Romanization } from '../romanize/service.ts';
import { BadRequest, MAX_REQUEST_BYTES, REJECT_PATH, RESOLVE_PATH, SCHEMA, readRequest, readRejection } from './contract.ts';

export const SERVICE = 'Chilpa Lyrics';
export const VERSION = '1.2.0';

export interface Service {
  resolver: Resolver;
  /** Translations, when the service makes them. */
  translation?: Translation;
  romanization?: Romanization;
  /** Requests a client may make each minute. */
  perMinute?: number;
  /** Translations a client may ask for each minute. */
  translatePerMinute?: number;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/**
 * Chilpa sends `User-Agent: Chilpa`. Any program can send that header, so
 * it is not authentication; it keeps the service from being used by accident.
 */
function isChilpa(request: Request): boolean {
  return (request.headers.get('User-Agent') || '').trim().toLowerCase().startsWith('chilpa');
}

const WINDOW_MS = 60_000;
const windows = new Map<string, { count: number; resetAt: number }>();

/**
 * A count per client and minute, in memory. Every running instance keeps
 * its own, so this slows one busy client down; it is not a quota.
 */
function overLimit(client: string, perMinute: number): number {
  const now = Date.now();
  if (windows.size > 10_000) {
    for (const [key, window] of windows) {
      if (now > window.resetAt) {
        windows.delete(key);
      }
    }
  }
  const window = windows.get(client);
  if (!window || now > window.resetAt) {
    windows.set(client, { count: 1, resetAt: now + WINDOW_MS });
    return 0;
  }
  if (window.count >= perMinute) {
    return Math.ceil((window.resetAt - now) / 1_000);
  }
  window.count += 1;
  return 0;
}

/** The providers and the translator, and whether each can be asked right now. No secrets. */
function health(service: Service) {
  const { resolver, translation } = service;
  const translator = translation && {
    id: translation.translator.id,
    model: translation.translator.model,
    state: !translation.translator.configured() ? 'unconfigured' : translation.health.pause(translation.translator.id) > 0 ? 'paused' : 'ok'
  };
  return {
    schema: SCHEMA,
    ...(translator ? { translator } : {}),
    providers: resolver.providers.map(provider => {
      const pause = resolver.health.pause(provider.id);
      const error = resolver.health.lastError(provider.id);
      return {
        id: provider.id,
        name: provider.name,
        priority: provider.priority,
        finest: finest(provider.capabilities),
        capabilities: provider.capabilities,
        state: !provider.configured() ? 'unconfigured' : pause > 0 ? 'paused' : 'ok',
        ...(pause > 0 ? { retry_after_ms: pause } : {}),
        ...(error !== undefined ? { error } : {})
      };
    })
  };
}

/** Reads a body up to the limit, or undefined when it is larger. */
async function readBody(request: Request, limit: number): Promise<string | undefined> {
  const declared = Number(request.headers.get('Content-Length') ?? '0');
  if (declared > limit) {
    return undefined;
  }
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/** The body as JSON, read by `read`, or the response that says why not. */
async function parsed<T>(request: Request, limit: number, read: (value: unknown) => T): Promise<T | Response> {
  const body = await readBody(request, limit);
  if (body === undefined) {
    return json({ error: 'The request is too large' }, 413);
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return json({ schema: SCHEMA, error: 'the body must be JSON' }, 400);
  }
  try {
    return read(value);
  } catch (error) {
    if (error instanceof BadRequest) {
      return json({ schema: SCHEMA, error: error.message }, 400);
    }
    throw error;
  }
}

/** A failure is an HTTP failure. It is never answered as "none". */
function unavailable(what: string, error: string, retryAfterMs: number | undefined): Response {
  const seconds = Math.max(Math.ceil((retryAfterMs ?? 15_000) / 1_000), 1);
  return json({ schema: SCHEMA, error: what, detail: error }, 503, { 'Retry-After': String(seconds) });
}

async function translate(request: Request, service: Service, client: string, defer?: Defer): Promise<Response> {
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  }
  const wait = overLimit(`translate:${client}`, service.translatePerMinute ?? 30);
  if (wait > 0) {
    return json({ error: 'Rate limit exceeded' }, 429, { 'Retry-After': String(wait) });
  }
  const asked = await parsed(request, MAX_TRANSLATE_REQUEST_BYTES, readTranslateRequest);
  if (asked instanceof Response) {
    return asked;
  }
  if (!service.translation) {
    return json({ schema: SCHEMA, status: 'none' });
  }
  const resolution = await service.translation.translate(asked, defer);
  switch (resolution.status) {
    case 'found':
      return json({ schema: SCHEMA, status: 'found', layer: resolution.layer });
    case 'none':
      return json({ schema: SCHEMA, status: 'none' });
    case 'failed':
      return unavailable('The translator could not be asked', resolution.error, resolution.retryAfterMs);
  }
}

async function romanize(request: Request, service: Service, client: string, defer?: Defer): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  // Share the generation rate with translation instead of doubling a client's allowance.
  const wait = overLimit(`translate:${client}`, service.translatePerMinute ?? 30);
  if (wait > 0) return json({ error: 'Rate limit exceeded' }, 429, { 'Retry-After': String(wait) });
  const asked = await parsed(request, MAX_TRANSLATE_REQUEST_BYTES, readRomanizeRequest);
  if (asked instanceof Response) return asked;
  if (!service.romanization) return json({ schema: SCHEMA, status: 'none' });
  const resolution = await service.romanization.romanize(asked, defer);
  if (resolution.status === 'failed') return unavailable('The romanizer could not be asked', resolution.error, resolution.retryAfterMs);
  return json({ schema: SCHEMA, ...resolution });
}

/**
 * Answers one request. `client` names who is asking, for the rate limit;
 * `defer` takes work that may finish after the answer is sent.
 */
export async function handle(request: Request, service: Service, client = 'unknown', defer?: Defer): Promise<Response> {
  if (!isChilpa(request)) {
    return json({ error: 'This service only serves Chilpa' }, 403);
  }
  const path = new URL(request.url).pathname;
  if (path === '/' || path === '/v1/health') {
    if (request.method !== 'GET') {
      return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    }
    return path === '/' ? json({ service: SERVICE, version: VERSION, schema: SCHEMA, endpoints: [`POST ${RESOLVE_PATH}`, `POST ${REJECT_PATH}`, `POST ${TRANSLATE_PATH}`, `POST ${ROMANIZE_PATH}`, 'GET /v1/health'] }) : json(health(service));
  }
  if (path === TRANSLATE_PATH) {
    return translate(request, service, client, defer);
  }
  if (path === ROMANIZE_PATH) return romanize(request, service, client, defer);
  if (path !== RESOLVE_PATH && path !== REJECT_PATH) {
    return json({ error: 'Not found' }, 404);
  }
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  }
  const wait = overLimit(client, service.perMinute ?? 120);
  if (wait > 0) {
    return json({ error: 'Rate limit exceeded' }, 429, { 'Retry-After': String(wait) });
  }

  if (path === REJECT_PATH) {
    const asked = await parsed(request, MAX_REQUEST_BYTES, readRejection);
    if (asked instanceof Response) return asked;
    let accepted: boolean;
    try {
      accepted = await service.resolver.reject(asked.track, asked.provider, asked.fingerprint);
    } catch {
      return json({ schema: SCHEMA, error: 'The report could not be saved' }, 503, { 'Retry-After': '60' });
    }
    return accepted ? json({ schema: SCHEMA, status: 'rejected' })
      : json({ schema: SCHEMA, error: 'This result is no longer in the recording cache' }, 409);
  }

  const asked = await parsed(request, MAX_REQUEST_BYTES, readRequest);
  if (asked instanceof Response) {
    return asked;
  }
  const resolution = await service.resolver.resolve(asked.track, asked.preferences, defer);
  switch (resolution.status) {
    case 'found':
      return json({ schema: SCHEMA, status: 'found', document: resolution.document });
    case 'none':
      return json({ schema: SCHEMA, status: 'none' });
    case 'failed':
      return unavailable('The lyrics providers could not be asked', resolution.error, resolution.retryAfterMs);
  }
}
