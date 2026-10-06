/**
 * LRCLIB, an open database of lyrics kept by its community.
 *
 * The order, at most three requests per track:
 *
 * 1. `/api/get` with title, artist, album and length. LRCLIB answers only
 *    when the length is within two seconds, so a hit here is nearly always
 *    the right recording.
 * 2. On a 404, `/api/search` with the names as written, and then with the
 *    barest variant if that found nothing.
 *
 * One lookup brings the best form each record has: its Lyricsfile when it
 * times the words, else its LRC by line, else its plain text. Those are not
 * three providers.
 *
 * What LRCLIB asks of clients is kept: a User-Agent that names the app, and
 * `Retry-After` handed to the resolver, which leaves LRCLIB alone for that
 * long.
 */

import { isEmpty } from '../../model/document.ts';
import type { Claim, Document } from '../../model/document.ts';
import { parseLrc, plainLyrics } from '../../model/lrc.ts';
import { subtitles } from '../../model/subtitles.ts';
import type { Track } from '../../matching/judge.ts';
import { withQuery } from '../http.ts';
import type { Http, Reply } from '../http.ts';
import { failed, variants } from '../provider.ts';
import type { Answer, Candidate, Capabilities, Provider } from '../provider.ts';
import { lyricsfile } from './lyricsfile.ts';

export const BASE = 'https://lrclib.net';
/** The most results of a search handed to the resolver. */
export const MAX_CANDIDATES = 8;
/** The longest wait LRCLIB may ask for that is passed on. */
const MAX_RETRY_MS = 3_600_000;

type Record_ = Record<string, unknown>;

const isObject = (value: unknown): value is Record_ => typeof value === 'object' && value !== null && !Array.isArray(value);
const stated = (record: Record_, key: string): string | undefined => {
  const value = record[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
};

/** A busy server, with the wait it asked for. */
class Busy extends Error {
  readonly retryAfterMs: number;
  constructor(status: number, retryAfterMs: number) {
    super(`LRCLIB is busy (${status})`);
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * A record as a candidate, or undefined when it carries no lyrics. An
 * instrumental has no lyrics to show.
 */
export function candidate(record: unknown): Candidate | undefined {
  if (!isObject(record) || record.instrumental === true) {
    return undefined;
  }
  let document: Document | undefined;
  const file = record.hasWordSync === true ? stated(record, 'lyricsfile') : undefined;
  if (file !== undefined) {
    document = lyricsfile(file);
  }
  const synced = stated(record, 'syncedLyrics');
  const plain = stated(record, 'plainLyrics');
  if (!document && synced !== undefined) {
    // Some records carry a subtitle file where the LRC should be. It has
    // no LRC stamp, so read as LRC it is counters and arrows as text.
    document = subtitles(synced) ?? parseLrc(synced);
    // "Synced" lyrics with no time in them say less than the plain text.
    if (document.timing === 'unsynced' && plain !== undefined) {
      document = undefined;
    }
  }
  if (!document && plain !== undefined) {
    document = subtitles(plain) ?? plainLyrics(plain);
  }
  if (!document || isEmpty(document)) {
    return undefined;
  }
  const claim: Claim = {};
  const title = stated(record, 'trackName');
  const artist = stated(record, 'artistName');
  const album = stated(record, 'albumName');
  if (title !== undefined) claim.title = title;
  if (artist !== undefined) claim.artist = artist;
  if (album !== undefined) claim.album = album;
  if (typeof record.duration === 'number' && record.duration > 0) {
    claim.duration_ms = Math.round(record.duration * 1_000);
  }
  return { claim, document, raw: JSON.stringify(record) };
}

export class Lrclib implements Provider {
  readonly id = 'lrclib';
  readonly name = 'LRCLIB';
  readonly priority: number;
  readonly capabilities: Capabilities = { plain: true, line: true, word: true, syllable: false };
  private readonly http: Http;
  private readonly userAgent: string;

  constructor(http: Http, options: { priority?: number; version?: string } = {}) {
    this.http = http;
    this.priority = options.priority ?? 1;
    // LRCLIB asks every client to say who it is and where it lives.
    this.userAgent = `Chilpa-Lyrics/${options.version ?? '1.0.0'} (https://chilpa.app)`;
  }

  configured(): boolean {
    return true;
  }

  read(raw: string): Candidate | undefined {
    try {
      return candidate(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }

  async lookup(track: Track, signal: AbortSignal): Promise<Answer> {
    const title = track.title.trim();
    const artist = track.artist.trim();
    if (title === '' || artist === '') {
      return { status: 'none' };
    }
    const seconds = track.duration_ms === undefined ? undefined : Math.round(track.duration_ms / 1_000);
    const length = seconds !== undefined && seconds >= 1 && seconds <= 3_600 ? seconds : undefined;
    try {
      // 1. The exact lookup.
      const query: Array<[string, string]> = [['track_name', title], ['artist_name', artist]];
      if (track.album !== undefined && track.album.trim() !== '') {
        query.push(['album_name', track.album.trim()]);
      }
      if (length !== undefined) {
        query.push(['duration', String(length)]);
      }
      const exact = await this.get('/api/get', query, signal);
      if (exact.status === 200) {
        const found = candidate(parse(exact.body));
        if (found) {
          return { status: 'found', candidates: [found] };
        }
      } else if (exact.status !== 404) {
        return failed(`LRCLIB answered ${exact.status}`);
      }

      // 2. Searches, with the names as written and then the barest ones.
      const ways = variants(track);
      const tried: string[] = [];
      for (const way of [ways[0], ways.at(-1)]) {
        if (!way || tried.includes(`${way.title}\u001f${way.artist}`)) {
          continue;
        }
        tried.push(`${way.title}\u001f${way.artist}`);
        const reply = await this.get('/api/search', [['track_name', way.title], ['artist_name', way.artist]], signal);
        if (reply.status !== 200) {
          return failed(`LRCLIB answered ${reply.status} to a search`);
        }
        const records = parse(reply.body);
        if (!Array.isArray(records)) {
          return failed('LRCLIB sent a search that is not a list');
        }
        const found: Array<{ distance: number; candidate: Candidate }> = [];
        for (const record of records) {
          const one = candidate(record);
          if (!one) {
            continue;
          }
          const theirs = isObject(record) && typeof record.duration === 'number' ? Math.round(record.duration) : undefined;
          const distance = length !== undefined && theirs !== undefined ? Math.abs(theirs - length) : Number.MAX_SAFE_INTEGER;
          found.push({ distance, candidate: one });
        }
        if (found.length > 0) {
          found.sort((a, b) => a.distance - b.distance);
          return { status: 'found', candidates: found.slice(0, MAX_CANDIDATES).map(f => f.candidate) };
        }
      }
      return { status: 'none' };
    } catch (error) {
      if (error instanceof Busy) {
        return failed(error.message, error.retryAfterMs);
      }
      return failed(error instanceof Error ? error.message : String(error));
    }
  }

  /** One GET, with LRCLIB's waits turned into a failure that carries them. */
  private async get(path: string, query: Array<[string, string]>, signal: AbortSignal): Promise<Reply> {
    const reply = await this.http.get(withQuery(`${BASE}${path}`, query), { 'User-Agent': this.userAgent, Accept: 'application/json' }, signal);
    if (reply.status === 429 || reply.status === 503) {
      throw new Busy(reply.status, Math.min(reply.retryAfterMs ?? 1_000, MAX_RETRY_MS));
    }
    return reply;
  }
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('LRCLIB sent what is not JSON');
  }
}
