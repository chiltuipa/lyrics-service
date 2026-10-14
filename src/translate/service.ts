/**
 * Translating a song's lines: what is already made is served, what is
 * not is asked of the translator once, and a translator that cannot be
 * asked is left alone for the pause it asked for.
 *
 * A request waits for the translator only so long. Past that, the work
 * goes on after the answer is sent and what it makes is kept, so the next
 * request for the same lines finds it. The client is told to ask again in
 * a few seconds; it never waits on a slow model.
 */

import type { Layer } from '../model/document.ts';
import { Health } from '../resolver/health.ts';
import type { Defer } from '../resolver/resolver.ts';
import type { TranslateRequest } from './contract.ts';
import { layerFrom, plan } from './gate.ts';
import type { Plan } from './gate.ts';
import { keyOf } from './store.ts';
import type { TranslationStore } from './store.ts';
import type { Answer, Job, Translator } from './translator.ts';

/** How long "no translation" is believed before the translator is asked again. */
export const NONE_FOR_S = 2 * 24 * 3_600;
/** How soon a client may ask again while its translation is still being made. */
const LATER_MS = 5_000;

export type TranslateResolution =
  | { status: 'found'; layer: Layer }
  | { status: 'none' }
  | { status: 'failed'; error: string; retryAfterMs?: number };

function failed(error: string, retryAfterMs?: number): TranslateResolution {
  return retryAfterMs === undefined ? { status: 'failed', error } : { status: 'failed', error, retryAfterMs };
}

export interface TranslationOptions {
  translator: Translator;
  store: TranslationStore;
  health?: Health;
  now?: () => number;
  /** The version of what the translator asks, kept with each row. */
  version?: number;
  /** How long a request waits for the translator before answering "later". */
  deadlineMs?: number;
  /** How long the translator may go on after that, for the next request. */
  hardTimeoutMs?: number;
}

export class Translation {
  readonly translator: Translator;
  readonly health: Health;
  private readonly store: TranslationStore;
  private readonly now: () => number;
  private readonly version: number;
  private readonly deadlineMs: number;
  private readonly hardTimeoutMs: number;

  constructor(options: TranslationOptions) {
    this.translator = options.translator;
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    this.health = options.health ?? new Health(this.now);
    this.version = options.version ?? 1;
    this.deadlineMs = options.deadlineMs ?? 8_000;
    this.hardTimeoutMs = options.hardTimeoutMs ?? 25_000;
  }

  async translate(request: TranslateRequest, defer: Defer = work => void work.catch(() => {})): Promise<TranslateResolution> {
    const made = plan(request.lines);
    if (made.asked.length === 0) {
      return { status: 'none' };
    }
    const key = await keyOf(made.asked, request.language);

    // 1. What is already made. A store that fails is a store that is empty.
    let row;
    try {
      row = await this.store.get(key);
    } catch {
      row = undefined;
    }
    if (row?.answers && row.answers.length === made.asked.length) {
      return { status: 'found', layer: this.layer(request, made, row.answers) };
    }
    if (row && !row.answers && this.seconds() - row.fetchedAt < NONE_FOR_S) {
      return { status: 'none' };
    }

    // 2. The translator, if it can be asked.
    const id = this.translator.id;
    if (!this.translator.configured()) {
      return { status: 'none' };
    }
    const pause = this.health.pause(id);
    if (pause > 0) {
      return failed(this.health.lastError(id) ?? 'the translator is paused', pause);
    }
    const job: Job = { lines: made.asked, to: request.language };
    if (request.from !== undefined) {
      job.from = request.from;
    }
    if (request.track) {
      job.title = request.track.title;
      job.artist = request.track.artist;
    }
    const controller = new AbortController();
    const hard = setTimeout(() => controller.abort(), this.hardTimeoutMs);
    const work = this.translator
      .translate(job, controller.signal)
      .then(answer => this.learn(key, request, made, answer))
      .finally(() => clearTimeout(hard));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = new Promise<'later'>(resolve => {
      timer = setTimeout(() => resolve('later'), this.deadlineMs);
    });
    const outcome = await Promise.race([work, later]);
    clearTimeout(timer);
    if (outcome === 'later') {
      defer(work);
      return failed('the translation is still being made', LATER_MS);
    }
    return outcome;
  }

  private async learn(key: string, request: TranslateRequest, made: Plan, answer: Answer): Promise<TranslateResolution> {
    const id = this.translator.id;
    const row = { model: this.translator.model, prompt: this.version, fetchedAt: this.seconds() };
    switch (answer.status) {
      case 'found': {
        this.health.succeeded(id);
        if (answer.lines.length !== made.asked.length) {
          return { status: 'none' };
        }
        await this.store.put(key, { ...row, answers: answer.lines }).catch(() => {});
        return { status: 'found', layer: this.layer(request, made, answer.lines) };
      }
      case 'none':
        this.health.succeeded(id);
        await this.store.put(key, row).catch(() => {});
        return { status: 'none' };
      case 'failed': {
        this.health.failed(id, answer.error, answer.retryAfterMs);
        return failed(answer.error, answer.retryAfterMs);
      }
    }
  }

  private layer(request: TranslateRequest, made: Plan, answers: string[]): Layer {
    return layerFrom(request.lines, made, answers, request.language, this.translator.id);
  }

  private seconds(): number {
    return Math.floor(this.now() / 1_000);
  }
}
