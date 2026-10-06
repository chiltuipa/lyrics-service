/**
 * The service as a function from a request to a response, with nothing in
 * it that belongs to one runtime. The Worker and the daemon both call this.
 */

import { finest } from '../providers/provider.ts';
import type { Defer, Resolver } from '../resolver/resolver.ts';
import { BadRequest, MAX_REQUEST_BYTES, RESOLVE_PATH, SCHEMA, readRequest } from './contract.ts';

export const SERVICE = 'Chilpa Lyrics';
export const VERSION = '1.0.0';

export interface Service {
  resolver: Resolver;
  /** Requests a client may make each minute. */
  perMinute?: number;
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

/** The providers and whether each can be asked right now. No secrets. */
function health(service: Service) {
  const { resolver } = service;
  return {
    schema: SCHEMA,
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
async function readBody(request: Request): Promise<string | undefined> {
  const declared = Number(request.headers.get('Content-Length') ?? '0');
  if (declared > MAX_REQUEST_BYTES) {
    return undefined;
  }
  const text = await request.text();
  return text.length > MAX_REQUEST_BYTES ? undefined : text;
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
    return path === '/' ? json({ service: SERVICE, version: VERSION, schema: SCHEMA, endpoints: [`POST ${RESOLVE_PATH}`, 'GET /v1/health'] }) : json(health(service));
  }
  if (path !== RESOLVE_PATH) {
    return json({ error: 'Not found' }, 404);
  }
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  }
  const wait = overLimit(client, service.perMinute ?? 120);
  if (wait > 0) {
    return json({ error: 'Rate limit exceeded' }, 429, { 'Retry-After': String(wait) });
  }

  let asked;
  try {
    const body = await readBody(request);
    if (body === undefined) {
      return json({ error: 'The request is too large' }, 413);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new BadRequest('the body must be JSON');
    }
    asked = readRequest(parsed);
  } catch (error) {
    if (error instanceof BadRequest) {
      return json({ schema: SCHEMA, error: error.message }, 400);
    }
    throw error;
  }

  const resolution = await service.resolver.resolve(asked.track, asked.preferences, defer);
  switch (resolution.status) {
    case 'found':
      return json({ schema: SCHEMA, status: 'found', document: resolution.document });
    case 'none':
      return json({ schema: SCHEMA, status: 'none' });
    case 'failed': {
      // A failure is an HTTP failure. It is never answered as "none".
      const seconds = Math.max(Math.ceil((resolution.retryAfterMs ?? 15_000) / 1_000), 1);
      return json({ schema: SCHEMA, error: 'The lyrics providers could not be asked', detail: resolution.error }, 503, { 'Retry-After': String(seconds) });
    }
  }
}
