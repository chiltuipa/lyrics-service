/**
 * Which providers are being left alone, and until when.
 *
 * A provider that fails is not asked again right away: it gets the pause it
 * asked for (`Retry-After`), or one that doubles with each failure in a row.
 * That is the circuit breaker: a provider that is down costs one slow
 * request, not one per track.
 *
 * The state lives in memory, per running instance. That is enough to stop
 * hammering a provider; it is not a shared quota.
 */

/** The first pause when the provider did not say how long. */
const FIRST_PAUSE_MS = 15_000;
/** The longest pause without the provider asking for one. */
const MAX_BACKOFF_MS = 10 * 60_000;
/** The longest pause a provider may ask for. */
const MAX_PAUSE_MS = 60 * 60_000;

interface State {
  until: number;
  failures: number;
  error: string;
}

export class Health {
  private readonly states = new Map<string, State>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  /** How long the provider is still paused, in milliseconds; 0 when it is not. */
  pause(id: string): number {
    const state = this.states.get(id);
    return state ? Math.max(state.until - this.now(), 0) : 0;
  }

  available(id: string): boolean {
    return this.pause(id) === 0;
  }

  /** Notes a failure and returns the pause it starts. */
  failed(id: string, error: string, retryAfterMs?: number): number {
    const failures = (this.states.get(id)?.failures ?? 0) + 1;
    const backoff = Math.min(FIRST_PAUSE_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
    const pause = Math.min(retryAfterMs ?? backoff, MAX_PAUSE_MS);
    this.states.set(id, { until: this.now() + pause, failures, error });
    return pause;
  }

  succeeded(id: string): void {
    this.states.delete(id);
  }

  /** The last failure of a provider that is still paused. */
  lastError(id: string): string | undefined {
    return this.available(id) ? undefined : this.states.get(id)?.error;
  }
}
