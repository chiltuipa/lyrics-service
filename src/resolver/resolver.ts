/**
 * Finds a track's lyrics among several providers.
 *
 * The flow:
 *
 * 1. What the cache already knows about the song, per provider, is read
 *    and judged again against the track asked about.
 * 2. The providers that could still improve on it are asked, all at once:
 *    those that are set up, are not paused, have not answered for this song
 *    yet, and could beat the best candidate in hand.
 * 3. Every candidate is judged against the track before anything else.
 *    Another song never gets to be compared on how well it is timed.
 * 4. Among the candidates that passed, the finest timing wins; then the
 *    provider's priority; then the better match.
 * 5. The first to answer does not win by being first. A lesser result is
 *    held while a provider that could do better is still to answer, and the
 *    wait ends as soon as nobody left could change the winner.
 * 6. What each provider gave is remembered: its best candidate, or that it
 *    had none. A provider that failed is remembered as nothing at all.
 * 7. A winner whose provider drops letters ("für" as "fr") waits for
 *    another provider's text too, and gets its letters back from it.
 *
 * The answer is one of three, and they are never folded into each other:
 * found, none (every provider that could answer said so), or failed (no
 * acceptable lyrics, and somebody who might have had them could not be
 * asked).
 */

import { BUCKET_TOLERANCE, NONE_FOR_S, USED_EVERY_S, identityOf } from '../cache/cache.ts';
import type { Found, Identity, LyricsCache, Row } from '../cache/cache.ts';
import { accepted, fold, judge, mainArtist } from '../matching/judge.ts';
import type { Track } from '../matching/judge.ts';
import { isEmpty, level } from '../model/document.ts';
import { mendLetters } from '../model/letters.ts';
import type { Document, Timing } from '../model/document.ts';
import { failed, finest } from '../providers/provider.ts';
import type { Answer, Candidate, Provider } from '../providers/provider.ts';
import { best, canBeat } from '../ranking/rank.ts';
import type { Ranked } from '../ranking/rank.ts';
import { Health } from './health.ts';
import { fingerprint, MemoryRejections } from '../cache/rejections.ts';
import type { Rejections } from '../cache/rejections.ts';

/** How long found lyrics are served before the provider is asked again. */
export const FOUND_FRESH_S = 30 * 24 * 3_600;
export { NONE_FOR_S };

export interface Preferences {
  /** Lyrics timed less finely than this are not an answer. */
  minimumSync: Timing;
  /** Reserved for translations; no provider uses it yet. */
  language?: string;
  /** Provider ids allowed for this request. Omitted means all configured providers. */
  providers?: string[];
}

export type Resolution =
  | { status: 'found'; document: Document }
  | { status: 'none' }
  | { status: 'failed'; error: string; retryAfterMs?: number };

export interface ResolverOptions {
  providers: Provider[];
  cache: LyricsCache;
  rejections?: Rejections;
  health?: Health;
  now?: () => number;
  /** How long one provider is waited for. */
  providerTimeoutMs?: number;
  /** How long the whole lookup may take. */
  deadlineMs?: number;
}

/** Work that may finish after the answer has been sent. */
export type Defer = (work: Promise<unknown>) => void;

interface Contender extends Ranked {
  provider: Provider;
  candidate: Candidate;
  document: Document;
  resultId: string;
}

interface Failure {
  provider: string;
  error: string;
  retryAfterMs?: number;
}

export class Resolver {
  readonly providers: Provider[];
  readonly health: Health;
  private readonly cache: LyricsCache;
  private readonly rejections: Rejections;
  private readonly now: () => number;
  private readonly providerTimeoutMs: number;
  private readonly deadlineMs: number;

  constructor(options: ResolverOptions) {
    this.providers = [...options.providers].sort((a, b) => a.priority - b.priority);
    this.cache = options.cache;
    this.rejections = options.rejections ?? new MemoryRejections();
    this.now = options.now ?? (() => Date.now());
    this.health = options.health ?? new Health(this.now);
    this.providerTimeoutMs = options.providerTimeoutMs ?? 4_000;
    this.deadlineMs = options.deadlineMs ?? 5_000;
  }

  async resolve(track: Track, preferences: Preferences, defer: Defer = work => void work.catch(() => {})): Promise<Resolution> {
    const identity = identityOf(track);
    const rejected = await this.rejections.get(identity);
    const blocked = new Set<string>();
    const writes: Promise<void>[] = [];
    const rememberLater = (write: Promise<void>) => { writes.push(write); defer(write); };
    const providers = preferences.providers === undefined ? this.providers : this.providers.filter(p => preferences.providers!.includes(p.id));
    const byId = new Map(providers.map(p => [p.id, p]));
    const contenders: Contender[] = [];
    const failures: Failure[] = [];
    /** Providers whose answer for this song is known and still believed. */
    const settled = new Set<string>();
    /** Providers whose lyrics for this song are old: served, and asked again. */
    const old = new Set<string>();

    const consider = async (provider: Provider, candidates: Candidate[]): Promise<Contender | undefined> => {
      const passed: Contender[] = [];
      for (const candidate of candidates) {
        if (isEmpty(candidate.document)) {
          continue;
        }
        const resultId = await fingerprint(candidate.document);
        if (rejected.some(row => row.provider === provider.id && row.fingerprint === resultId)) {
          blocked.add(provider.id);
          continue;
        }
        const presentation = present(track, candidate);
        if (presentation) {
          passed.push({ provider, candidate, resultId, document: presentation.document, timing: presentation.document.timing, priority: provider.priority, score: presentation.score });
        }
      }
      const top = best(passed);
      if (top) {
        contenders.push(top);
      }
      return top;
    };
    /** A winner that drops letters, with no other provider's text yet to put them back from. */
    const wantsText = (winner: Contender | undefined) =>
      winner !== undefined && winner.provider.dropsLetters === true && contenders.every(c => c.provider === winner.provider);

    // 1. What the cache knows. A cache that fails is a cache that is empty.
    let rows: Row[] = [];
    try {
      rows = await this.cache.get(identity);
    } catch {
      rows = [];
    }
    const nowS = Math.floor(this.now() / 1_000);
    if (rows.some(row => row.found && nowS - row.usedAt >= USED_EVERY_S)) {
      // Nobody waits for it, and an answer does not depend on it.
      defer(this.cache.touch(identity).catch(() => {}));
    }
    const seen = new Set<string>();
    for (const row of rows) {
      const provider = byId.get(row.provider);
      if (!provider || seen.has(row.provider) || Math.abs(row.bucket - identity.bucket) > BUCKET_TOLERANCE) {
        continue;
      }
      const age = nowS - row.fetchedAt;
      if (!row.found) {
        // "None" was said for one length; it says nothing about another.
        if (row.parser === this.cache.parserVersion && row.bucket === identity.bucket && age < NONE_FOR_S) {
          seen.add(row.provider);
          settled.add(row.provider);
        }
        continue;
      }
      // A row from an older reader is read again from what the provider sent.
      const current = row.parser === this.cache.parserVersion;
      const candidate: Candidate | undefined = current ? row.found : row.found.raw !== undefined ? provider.read(row.found.raw) : undefined;
      if (!candidate || !await consider(provider, [candidate])) {
        continue;
      }
      seen.add(row.provider);
      if (!current) {
        rememberLater(this.cache.putFound(identity, provider.id, found(candidate)));
      }
      if (age < FOUND_FRESH_S) {
        settled.add(row.provider);
      } else {
        old.add(row.provider);
      }
    }

    // 2. Who is asked.
    const reach = (p: Provider) => ({ finest: finest(p.capabilities), priority: p.priority });
    const asked: Provider[] = [];
    for (const provider of providers) {
      if (!provider.configured() || settled.has(provider.id)) {
        continue;
      }
      if (level(finest(provider.capabilities)) < level(preferences.minimumSync)) {
        continue;
      }
      const pause = this.health.pause(provider.id);
      if (!canBeat(reach(provider), best(contenders)) && !wantsText(best(contenders))) {
        // It cannot change this answer. If what it gave is old, it is asked
        // again without holding the answer up.
        if (old.has(provider.id) && pause === 0) {
          defer(this.ask(provider, track, new AbortController().signal).then(answer => this.learn(identity, track, provider, answer)));
        }
        continue;
      }
      if (pause > 0) {
        failures.push({ provider: provider.id, error: this.health.lastError(provider.id) ?? 'paused', retryAfterMs: pause });
        continue;
      }
      asked.push(provider);
    }

    // 3 to 5. Ask them at once and wait while the winner can still change.
    if (asked.length > 0) {
      const abort = new AbortController();
      const waiting = new Map<string, Promise<{ provider: Provider; answer: Answer }>>();
      for (const provider of asked) {
        waiting.set(provider.id, this.ask(provider, track, abort.signal).then(answer => ({ provider, answer })));
      }
      let alarm: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<undefined>(resolve => {
        alarm = setTimeout(() => resolve(undefined), this.deadlineMs);
      });
      while (waiting.size > 0) {
        const winner = best(contenders);
        if (winner && ![...waiting.keys()].some(id => canBeat(reach(byId.get(id)!), winner)) && !wantsText(winner)) {
          break;
        }
        const next = await Promise.race([deadline, ...waiting.values()]);
        if (!next) {
          for (const id of waiting.keys()) {
            failures.push({ provider: id, error: 'the lookup ran out of time' });
          }
          break;
        }
        const { provider, answer } = next;
        waiting.delete(provider.id);
        if (answer.status === 'failed') {
          const pause = this.health.failed(provider.id, answer.error, answer.retryAfterMs);
          failures.push({ provider: provider.id, error: answer.error, retryAfterMs: pause });
          continue;
        }
        this.health.succeeded(provider.id);
        const top = answer.status === 'found' ? await consider(provider, answer.candidates) : undefined;
        if (top || !blocked.has(provider.id)) rememberLater(this.remember(identity, provider, top?.candidate));
      }
      clearTimeout(alarm);
      abort.abort();
    }

    await Promise.allSettled(writes);
    const latest = await this.rejections.get(identity);
    const eligible = contenders.filter(one => !latest.some(row => row.provider === one.provider.id && row.fingerprint === one.resultId));
    const winner = best(eligible);
    if (winner && level(winner.timing) >= level(preferences.minimumSync)) {
      const { provider, candidate } = winner;
      const document = mendLetters(winner.document, eligible.filter(c => c !== winner).map(c => c.document));
      return { status: 'found', document: { ...document, source: { provider: provider.id, name: provider.name, claim: candidate.claim, result_id: winner.resultId } } };
    }
    if (failures.length > 0) {
      const waits = failures.map(f => f.retryAfterMs).filter((w): w is number => w !== undefined);
      const error = failures.map(f => `${f.provider}: ${f.error}`).join('; ');
      return waits.length > 0 ? failed(error, Math.min(...waits)) as Resolution : { status: 'failed', error };
    }
    return { status: 'none' };
  }

  /** I accept only a result already present in this recording's provider cache. */
  async reject(track: Track, provider: string, resultId: string): Promise<boolean> {
    const identity = identityOf(track);
    if ((await this.rejections.get(identity)).some(row => row.provider === provider && row.fingerprint === resultId)) return true;
    const rows = await this.cache.get(identity);
    const matching: Row[] = [];
    for (const row of rows) {
      if (row.provider === provider && row.found && await fingerprint(row.found.document) === resultId) matching.push(row);
    }
    if (matching.length === 0) return false;
    await this.rejections.put(identity, { provider, fingerprint: resultId });
    for (const row of matching) await this.cache.invalidate({ key: identity.key, bucket: row.bucket }, provider);
    return true;
  }

  /** 6. A provider's best candidate, or the fact that it has none for this song. */
  private remember(identity: Identity, provider: Provider, candidate: Candidate | undefined): Promise<void> {
    return candidate ? this.cache.putFound(identity, provider.id, found(candidate)) : this.cache.putNone(provider.id, identity);
  }

  /** Takes in an answer nobody is waiting for: its pause, or what it found. */
  private async learn(identity: Identity, track: Track, provider: Provider, answer: Answer): Promise<void> {
    if (answer.status === 'failed') {
      this.health.failed(provider.id, answer.error, answer.retryAfterMs);
      return;
    }
    this.health.succeeded(provider.id);
    const passed: Array<Ranked & { candidate: Candidate }> = [];
    const rejected = await this.rejections.get(identity);
    let blocked = false;
    for (const candidate of answer.status === 'found' ? answer.candidates : []) {
      const resultId = await fingerprint(candidate.document);
      if (rejected.some(row => row.provider === provider.id && row.fingerprint === resultId)) { blocked = true; continue; }
      const presentation = present(track, candidate);
      if (presentation && !isEmpty(presentation.document)) {
        passed.push({ candidate, timing: presentation.document.timing, priority: provider.priority, score: presentation.score });
      }
    }
    const winner = best(passed);
    if (winner || !blocked) await this.remember(identity, provider, winner?.candidate);
  }

  /** One provider, with its own time limit. It never rejects. */
  private async ask(provider: Provider, track: Track, signal: AbortSignal): Promise<Answer> {
    let alarm: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Answer>(resolve => {
      alarm = setTimeout(() => resolve(failed(`${provider.name} did not answer in time`)), this.providerTimeoutMs);
    });
    try {
      return await Promise.race([provider.lookup(track, signal), late]);
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(alarm);
    }
  }
}

/** I retain text for nearby editions without presenting their timing as reliable. */
function present(track: Track, candidate: Candidate): { document: Document; score: number } | undefined {
  let document = candidate.document;
  let verdict = judge(track, candidate.claim, document);
  const length = candidate.claim.duration_ms ?? document.duration_ms;
  const title = candidate.claim.title ?? document.title;
  const artist = candidate.claim.artist ?? document.artist;
  if (!accepted(verdict) && document.timing !== 'unsynced' && track.duration_ms !== undefined
      && length !== undefined && Math.abs(track.duration_ms - length) <= 5_000
      && title !== undefined && artist !== undefined && fold(title) === fold(track.title)
      && fold(mainArtist(artist)) === fold(mainArtist(track.artist))) {
    document = {
      ...document, timing: 'unsynced',
      lines: document.lines.map(({ start_ms, end_ms, segments, ...line }) => line),
      ...(document.layers ? { layers: document.layers.map(layer => ({ ...layer,
        lines: layer.lines.map(({ segments, ...line }) => line) })) } : {})
    };
    verdict = judge(track, candidate.claim, document);
  }
  return accepted(verdict) ? { document, score: verdict.score } : undefined;
}

function found(candidate: Candidate): Found {
  return candidate.raw === undefined ? { claim: candidate.claim, document: candidate.document } : { claim: candidate.claim, document: candidate.document, raw: candidate.raw };
}
