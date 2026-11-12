import type { Layer } from '../model/document.ts';
import { Health } from '../resolver/health.ts';
import type { Defer } from '../resolver/resolver.ts';
import type { TranslationStore } from '../translate/store.ts';
import { keyOf } from '../translate/store.ts';
import type { Answer } from '../translate/translator.ts';
import { PROMPT_VERSION } from './claude.ts';
import { languageOf, needsRomanization } from './contract.ts';
import type { RomanizeRequest } from './contract.ts';

export interface Romanizer {
  readonly id: string;
  readonly model: string;
  configured(): boolean;
  romanize(request: RomanizeRequest, signal: AbortSignal): Promise<Answer>;
}

export type RomanizeResolution = { status: 'found'; layer: Layer } | { status: 'none' }
  | { status: 'failed'; error: string; retryAfterMs?: number };

interface Options {
  romanizer: Romanizer;
  store: TranslationStore;
  health?: Health;
  now?: () => number;
  deadlineMs?: number;
  hardTimeoutMs?: number;
}

const NONE_FOR_S = 2 * 24 * 3_600;
/** At most eight jobs per service instance, each bounded by the 128 KiB request limit. */
const MAX_IN_FLIGHT = 8;

export class Romanization {
  readonly romanizer: Romanizer;
  readonly health: Health;
  private readonly store: TranslationStore;
  private readonly now: () => number;
  private readonly deadlineMs: number;
  private readonly hardTimeoutMs: number;
  private readonly inFlight = new Map<string, Promise<RomanizeResolution>>();

  constructor(options: Options) {
    this.romanizer = options.romanizer;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.health = options.health ?? new Health(this.now);
    this.deadlineMs = options.deadlineMs ?? 8_000;
    this.hardTimeoutMs = options.hardTimeoutMs ?? 25_000;
  }

  async romanize(request: RomanizeRequest, defer: Defer = work => void work.catch(() => {})): Promise<RomanizeResolution> {
    if (!request.lines.some(needsRomanization)) return { status: 'none' };
    // Full context, source language, scheme, model and prompt revision belong to identity.
    const context = JSON.stringify([request.from ?? '', request.scheme, this.romanizer.model, PROMPT_VERSION,
      request.track?.title ?? '', request.track?.artist ?? '', request.lines]);
    const key = `romanization:${await keyOf([context], 'und-Latn')}`;
    const row = await this.store.get(key).catch(() => undefined);
    if (row?.answers && validAnswers(request, row.answers)) return this.layer(request, row.answers);
    if (row && !row.answers && Math.floor(this.now() / 1_000) - row.fetchedAt < NONE_FOR_S) return { status: 'none' };
    if (!this.romanizer.configured()) return { status: 'none' };
    const pause = this.health.pause(this.romanizer.id);
    if (pause > 0) return { status: 'failed', error: 'the romanizer is paused', retryAfterMs: pause };
    let work = this.inFlight.get(key);
    if (!work) {
      if (this.inFlight.size >= MAX_IN_FLIGHT) return { status: 'failed', error: 'the romanizer is busy', retryAfterMs: 5_000 };
      const controller = new AbortController();
      let hard: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<Answer>(resolve => {
        hard = setTimeout(() => {
          controller.abort();
          resolve({ status: 'failed', error: 'the romanizer timed out', retryAfterMs: 5_000 });
        }, this.hardTimeoutMs);
      });
      const generated = Promise.resolve().then(() => this.romanizer.romanize(request, controller.signal))
        .catch(() => ({ status: 'failed', error: 'the romanizer could not answer', retryAfterMs: 5_000 } as const));
      work = Promise.race([generated, timeout])
        .then(answer => this.learn(key, request, answer))
        .catch(() => ({ status: 'failed', error: 'the romanizer could not answer' } as const))
        .finally(() => { clearTimeout(hard); this.inFlight.delete(key); });
      this.inFlight.set(key, work);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = new Promise<'later'>(resolve => { timer = setTimeout(() => resolve('later'), this.deadlineMs); });
    const result = await Promise.race([work, later]);
    clearTimeout(timer);
    if (result === 'later') {
      defer(work);
      return { status: 'failed', error: 'the romanization is still being made', retryAfterMs: 5_000 };
    }
    return result;
  }

  private async learn(key: string, request: RomanizeRequest, answer: Answer): Promise<RomanizeResolution> {
    const generator = this.romanizer;
    if (answer.status === 'failed') {
      this.health.failed(generator.id, answer.error, answer.retryAfterMs);
      return answer;
    }
    if (answer.status === 'found' && !validAnswers(request, answer.lines)) return { status: 'failed', error: 'the romanizer returned an invalid layer' };
    this.health.succeeded(generator.id);
    const row = { model: generator.model, prompt: PROMPT_VERSION, fetchedAt: Math.floor(this.now() / 1_000),
      ...(answer.status === 'found' ? { answers: answer.lines } : {}) };
    await this.store.put(key, row).catch(() => {});
    return answer.status === 'found' ? this.layer(request, answer.lines) : { status: 'none' };
  }

  private layer(request: RomanizeRequest, answers: string[]): RomanizeResolution {
    const lines = answers.flatMap((text, line) => text.trim() && needsRomanization(request.lines[line]!) ? [{ line, text }] : []);
    return lines.length ? { status: 'found', layer: { kind: 'romanization', language: languageOf(request.from), provider: this.romanizer.id, lines } } : { status: 'none' };
  }
}

function validAnswers(request: RomanizeRequest, answers: string[]): boolean {
  return answers.length === request.lines.length && answers.reduce((bytes, text) => bytes + new TextEncoder().encode(text).byteLength, 0) <= 128 * 1024
    && answers.every((text, line) => text === '' || (text.length <= 4_000 && text.trim() !== ''
      && needsRomanization(request.lines[line]!) && !needsRomanization(text) && /\p{Script=Latin}/u.test(text)));
}
