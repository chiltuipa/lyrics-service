/**
 * What every translator looks like to the service. Like a lyrics
 * provider, it answers one of three things, and the difference is kept all
 * the way to the HTTP answer: found, none (these lines cannot be
 * translated), or failed (it could not be asked: no credit, a pause, the
 * network), which is never remembered.
 */

export interface Job {
  /** Distinct lines with letters, as the gate planned them. */
  lines: string[];
  /** The language wanted. */
  to: string;
  /** The language sung, when known. */
  from?: string;
  title?: string;
  artist?: string;
}

export type Answer =
  | { status: 'found'; lines: string[] }
  | { status: 'none' }
  | { status: 'failed'; error: string; retryAfterMs?: number };

export interface Translator {
  readonly id: string;
  /** What produced the translations, for the row that keeps them. */
  readonly model: string;
  /** False while it lacks what it needs to work, such as its key. */
  configured(): boolean;
  translate(job: Job, signal: AbortSignal): Promise<Answer>;
}

export function failed(error: string, retryAfterMs?: number): Answer {
  return retryAfterMs === undefined ? { status: 'failed', error } : { status: 'failed', error, retryAfterMs };
}
