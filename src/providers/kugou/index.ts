/**
 * Kugou, through the lyrics search its own players use, which asks for no
 * account and no key.
 *
 * The order, four requests for most tracks and never more than eight:
 *
 * 1. `/search` with "artist - title" and the track's length. It answers
 *    with candidates: lyrics somebody timed, each for a song, a singer and
 *    a length. With nothing found, the barest way of writing the names is
 *    tried once.
 * 2. `/download` for the candidates closest in length, three at most, as
 *    KRC (timed by word, sometimes with a translation and a romanization)
 *    and, when a candidate has no KRC, as LRC.
 *
 * What a candidate says it is comes from the search, never from the track
 * asked about: the resolver judges it.
 *
 * Requests say who makes them, like every other provider's.
 */

import { isEmpty } from '../../model/document.ts';
import type { Claim, Document } from '../../model/document.ts';
import { parseLrc } from '../../model/lrc.ts';
import type { Track } from '../../matching/judge.ts';
import { withQuery } from '../http.ts';
import type { Http } from '../http.ts';
import { failed, variants } from '../provider.ts';
import type { Answer, Candidate, Capabilities, Provider } from '../provider.ts';
import { withoutClosingCredits } from '../credits.ts';
import { withoutHeadings } from './headings.ts';
import { krc, textOf, unpack } from './krc.ts';

export const BASE = 'https://lyrics.kugou.com';
/** The most candidates downloaded for one track. */
export const MAX_CANDIDATES = 3;
/** The longest wait Kugou may ask for that is passed on. */
const MAX_RETRY_MS = 3_600_000;

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const stated = (fields: Fields, key: string): string | undefined => {
  const value = fields[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
};

/** Why a request could not be answered. */
class Failure extends Error {
  readonly retryAfterMs?: number;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/** What is kept of a candidate: what it says it is, and its lyrics unpacked. */
interface Kept {
  song?: string;
  singer?: string;
  duration_ms?: number;
  format: 'krc' | 'lrc';
  text: string;
}

function candidateOf(kept: Kept): Candidate | undefined {
  const read: Document | undefined = kept.format === 'krc' ? krc(kept.text) : parseLrc(kept.text);
  if (!read || isEmpty(read)) {
    return undefined;
  }
  const document = withoutClosingCredits(withoutHeadings(read, { title: kept.song, artist: kept.singer }));
  const claim: Claim = {};
  if (kept.song !== undefined) claim.title = kept.song;
  if (kept.singer !== undefined) claim.artist = kept.singer;
  if (kept.duration_ms !== undefined) claim.duration_ms = kept.duration_ms;
  return { claim, document, raw: JSON.stringify(kept) };
}

export class Kugou implements Provider {
  readonly id = 'kugou';
  readonly name = 'Kugou';
  readonly priority: number;
  readonly capabilities: Capabilities = { plain: true, line: true, word: true, syllable: false };
  // Its KRC and its LRC alike: Rammstein's "Adios" comes as "Nichts war fr dich".
  readonly dropsLetters = true;
  private readonly http: Http;
  private readonly userAgent: string;

  constructor(http: Http, options: { priority?: number; version?: string } = {}) {
    this.http = http;
    this.priority = options.priority ?? 6;
    this.userAgent = `Chilpa-Lyrics/${options.version ?? '1.0.0'} (https://chilpa.app)`;
  }

  configured(): boolean {
    return true;
  }

  read(raw: string): Candidate | undefined {
    try {
      const kept = JSON.parse(raw) as Kept;
      return isObject(kept) && typeof kept.text === 'string' && (kept.format === 'krc' || kept.format === 'lrc') ? candidateOf(kept) : undefined;
    } catch {
      return undefined;
    }
  }

  async lookup(track: Track, signal: AbortSignal): Promise<Answer> {
    if (track.title.trim() === '' || track.artist.trim() === '') {
      return { status: 'none' };
    }
    try {
      // 1. The candidates, with the names as written and then the barest.
      const ways = variants(track);
      let listed: Fields[] = [];
      const tried: string[] = [];
      for (const way of [ways[0], ways.at(-1)]) {
        const keyword = way ? `${way.artist.trim()} - ${way.title.trim()}` : '';
        if (keyword === '' || tried.includes(keyword)) {
          continue;
        }
        tried.push(keyword);
        const query: Array<[string, string]> = [['ver', '1'], ['man', 'yes'], ['client', 'pc'], ['keyword', keyword]];
        if (track.duration_ms !== undefined) {
          query.push(['duration', String(track.duration_ms)]);
        }
        query.push(['hash', '']);
        const found = await this.call('/search', query, signal);
        listed = (Array.isArray(found.candidates) ? found.candidates : []).filter(isObject);
        if (listed.length > 0) {
          break;
        }
      }
      if (listed.length === 0) {
        return { status: 'none' };
      }
      const length = (c: Fields) => (typeof c.duration === 'number' && c.duration > 0 ? c.duration : undefined);
      const distance = (c: Fields) => {
        const theirs = length(c);
        return track.duration_ms !== undefined && theirs !== undefined ? Math.abs(theirs - track.duration_ms) : Number.MAX_SAFE_INTEGER;
      };
      const closest = listed.map((c, i) => ({ c, i })).sort((a, b) => distance(a.c) - distance(b.c) || a.i - b.i).slice(0, MAX_CANDIDATES);

      // 2. Their lyrics.
      const candidates: Candidate[] = [];
      let failure: Failure | undefined;
      for (const { c } of closest) {
        const id = stated(c, 'id');
        const accesskey = stated(c, 'accesskey');
        if (id === undefined || accesskey === undefined) {
          continue;
        }
        try {
          const kept = await this.download(id, accesskey, signal);
          if (!kept) {
            continue;
          }
          const song = stated(c, 'song');
          const singer = stated(c, 'singer');
          const duration = length(c);
          if (song !== undefined) kept.song = song;
          if (singer !== undefined) kept.singer = singer;
          if (duration !== undefined) kept.duration_ms = Math.round(duration);
          const one = candidateOf(kept);
          if (one) {
            candidates.push(one);
          }
        } catch (error) {
          if (!(error instanceof Failure)) {
            throw error;
          }
          failure = error;
        }
      }
      if (candidates.length > 0) {
        return { status: 'found', candidates };
      }
      // Lyrics were listed and could not be fetched: that is not "none".
      return failure ? failed(failure.message, failure.retryAfterMs) : { status: 'none' };
    } catch (error) {
      if (error instanceof Failure) {
        return failed(error.message, error.retryAfterMs);
      }
      return failed(error instanceof Error ? error.message : String(error));
    }
  }

  /** One candidate's lyrics: its KRC, or its LRC when it has no KRC. */
  private async download(id: string, accesskey: string, signal: AbortSignal): Promise<Kept | undefined> {
    const query = (fmt: string): Array<[string, string]> => [['ver', '1'], ['client', 'pc'], ['id', id], ['accesskey', accesskey], ['fmt', fmt], ['charset', 'utf8']];
    const packed = stated(await this.call('/download', query('krc'), signal), 'content');
    const words = packed === undefined ? undefined : await unpack(packed);
    if (words !== undefined) {
      return { format: 'krc', text: words };
    }
    const plain = stated(await this.call('/download', query('lrc'), signal), 'content');
    const lines = plain === undefined ? undefined : textOf(plain);
    return lines === undefined ? undefined : { format: 'lrc', text: lines };
  }

  /** One GET. Kugou says how it went in the body, next to the HTTP status. */
  private async call(path: string, query: Array<[string, string]>, signal: AbortSignal): Promise<Fields> {
    let reply;
    try {
      reply = await this.http.get(withQuery(`${BASE}${path}`, query), { 'User-Agent': this.userAgent, Accept: 'application/json' }, signal);
    } catch (error) {
      throw new Failure(`Kugou could not be reached: ${error instanceof Error ? error.message : 'error'}`);
    }
    if (reply.status === 429 || reply.status === 503) {
      throw new Failure(`Kugou is busy (${reply.status})`, Math.min(reply.retryAfterMs ?? 1_000, MAX_RETRY_MS));
    }
    if (reply.status !== 200) {
      throw new Failure(`Kugou answered ${reply.status}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(reply.body);
    } catch {
      throw new Failure('Kugou sent what is not JSON');
    }
    if (!isObject(body) || body.status !== 200) {
      throw new Failure(`Kugou refused the request (${isObject(body) ? String(body.status) : 'no status'})`);
    }
    return body;
  }
}
