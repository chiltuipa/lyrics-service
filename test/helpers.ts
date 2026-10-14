import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Track } from '../src/matching/judge.ts';
import type { Document, Timing } from '../src/model/document.ts';
import { parseLrc } from '../src/model/lrc.ts';
import type { Http, Reply } from '../src/providers/http.ts';
import type { Answer, Candidate, Capabilities, Provider } from '../src/providers/provider.ts';
import type { Answer as TranslatorAnswer, Job, Translator } from '../src/translate/translator.ts';

export const HERE = dirname(fileURLToPath(import.meta.url));

export function fixture(name: string): string {
  return readFileSync(join(HERE, 'fixtures', name), 'utf8');
}

export function reply(status: number, body: string, retryAfterMs?: number): Reply {
  return retryAfterMs === undefined ? { status, body } : { status, body, retryAfterMs };
}

/** Answers from a list, in order, and remembers what was asked. */
export class Recorded implements Http {
  readonly asked: URL[] = [];
  private readonly replies: Array<Reply | Error>;

  constructor(replies: Array<Reply | Error>) {
    this.replies = [...replies];
  }

  async get(url: string): Promise<Reply> {
    this.asked.push(new URL(url));
    const next = this.replies.shift();
    if (!next) {
      throw new Error('nothing more was recorded');
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }
}

/** Answers by the path asked for, any number of times. */
export class Routed implements Http {
  readonly asked: URL[] = [];
  private readonly routes: Record<string, Reply | Error>;

  constructor(routes: Record<string, Reply | Error>) {
    this.routes = routes;
  }

  async get(url: string): Promise<Reply> {
    const asked = new URL(url);
    this.asked.push(asked);
    const route = Object.keys(this.routes).find(path => asked.pathname.endsWith(path));
    const next = route === undefined ? undefined : this.routes[route];
    if (!next) {
      return { status: 404, body: '{}' };
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }
}

export const LINES = '[00:01.00]Line timed';
export const WORDS = '[00:01.00]<00:01.00>Word <00:01.50>timed';
export const PLAIN = 'Just words';

export function track(overrides: Partial<Track> = {}): Track {
  return { title: 'Song', artist: 'Someone', duration_ms: 200_000, ...overrides };
}

export function candidate(lrc: string, durationMs: number | undefined = 200_000, overrides: Partial<Candidate['claim']> = {}): Candidate {
  const claim: Candidate['claim'] = { title: 'Song', artist: 'Someone', ...overrides };
  if (durationMs !== undefined) {
    claim.duration_ms = durationMs;
  }
  return { claim, document: parseLrc(lrc), raw: lrc };
}

const CAPABILITIES: Record<Timing, Capabilities> = {
  unsynced: { plain: true, line: false, word: false, syllable: false },
  line: { plain: true, line: true, word: false, syllable: false },
  word: { plain: true, line: true, word: true, syllable: false },
  syllable: { plain: true, line: true, word: true, syllable: true }
};

/** A provider that answers what it is told to, after a delay. */
export class Fake implements Provider {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly capabilities: Capabilities;
  calls = 0;
  answer: Answer;
  delayMs: number;
  isConfigured = true;
  reader: (raw: string) => Candidate | undefined = () => undefined;

  constructor(id: string, priority: number, finest: Timing, answer: Answer, delayMs = 0) {
    this.id = id;
    this.name = id.toUpperCase();
    this.priority = priority;
    this.capabilities = CAPABILITIES[finest];
    this.answer = answer;
    this.delayMs = delayMs;
  }

  configured(): boolean {
    return this.isConfigured;
  }

  read(raw: string): Candidate | undefined {
    return this.reader(raw);
  }

  async lookup(_: Track, signal: AbortSignal): Promise<Answer> {
    this.calls += 1;
    if (this.delayMs > 0) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, this.delayMs);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.answer;
  }
}

export const found = (...candidates: Candidate[]): Answer => ({ status: 'found', candidates });
export const none: Answer = { status: 'none' };
export const failure = (error: string, retryAfterMs?: number): Answer =>
  retryAfterMs === undefined ? { status: 'failed', error } : { status: 'failed', error, retryAfterMs };

export function starts(document: Document): Array<number | undefined> {
  return document.lines.map(line => line.start_ms);
}

/** A translator that answers what it is told to, after a delay. */
export class FakeTranslator implements Translator {
  readonly id = 'fake';
  readonly model = 'fake-model';
  calls = 0;
  jobs: Job[] = [];
  isConfigured = true;
  answer: TranslatorAnswer;
  delayMs: number;
  constructor(answer: TranslatorAnswer, delayMs = 0) {
    this.answer = answer;
    this.delayMs = delayMs;
  }
  configured(): boolean {
    return this.isConfigured;
  }
  async translate(job: Job, signal: AbortSignal): Promise<TranslatorAnswer> {
    this.calls += 1;
    this.jobs.push(job);
    if (this.delayMs > 0) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, this.delayMs);
        signal.addEventListener('abort', () => (clearTimeout(timer), resolve()));
      });
    }
    return this.answer;
  }
}
