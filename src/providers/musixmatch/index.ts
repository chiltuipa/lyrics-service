/**
 * Musixmatch, through its documented API (`api.musixmatch.com/ws/1.1`).
 *
 * One lookup, two or three requests:
 *
 * 1. `matcher.track.get` finds the track, by ISRC when there is one, else
 *    by title and artist. It says what the track is and which forms of
 *    lyrics it has.
 * 2. The finest form it has is fetched: the richsync (timed by word), else
 *    the subtitle (LRC by line), else the plain text. When the track's
 *    length is known, only a sync made for that length is asked for.
 *
 * Musixmatch answers HTTP 200 and puts the real status in the body. A 404
 * there is "none". Anything about the key, the plan or the quota (401, 402,
 * 403) is a failure with a pause: this provider cannot say whether lyrics
 * exist, and the resolver falls back on the others.
 *
 * How Musixmatch is reached stays in this file. Nothing outside it knows
 * its fields, its statuses or its key.
 */

import { isEmpty } from '../../model/document.ts';
import type { Claim, Document } from '../../model/document.ts';
import { parseLrc, plainLyrics } from '../../model/lrc.ts';
import type { Track } from '../../matching/judge.ts';
import { withQuery } from '../http.ts';
import type { Http } from '../http.ts';
import { failed } from '../provider.ts';
import type { Answer, Candidate, Capabilities, Provider } from '../provider.ts';
import { richsync } from './richsync.ts';

export const BASE = 'https://api.musixmatch.com/ws/1.1';

/** The widest difference in length, in seconds, a sync is asked with. */
const MAX_DEVIATION_S = 2;
/** The pause after an answer about the key or the plan. */
const KEY_PAUSE_MS = 10 * 60_000;
/** The pause after the quota runs out. */
const QUOTA_PAUSE_MS = 60 * 60_000;
/** Text a plan that may not show whole lyrics appends to an excerpt. */
const EXCERPT_MARK = 'NOT for Commercial use';

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const stated = (fields: Fields, key: string): string | undefined => {
  const value = fields[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
};
const flag = (fields: Fields, key: string): boolean => fields[key] === 1 || fields[key] === true;
const whole = (fields: Fields, key: string): number | undefined => {
  const value = fields[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
};

/** Why a call could not be answered. */
class Failure extends Error {
  readonly retryAfterMs?: number;
  /** The plan does not include the method: another form may still come. */
  readonly refused: boolean;
  constructor(message: string, retryAfterMs?: number, refused = false) {
    super(message);
    this.refused = refused;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/** What is kept of a lookup, enough to read the lyrics again. */
interface Kept {
  track: Fields;
  form: 'richsync' | 'subtitle' | 'lyrics';
  body: string;
  length_s?: number;
  language?: string;
}

/** The candidate for what was kept, or undefined when it has no lyrics. */
function candidateOf(kept: Kept): Candidate | undefined {
  if (kept.body.includes(EXCERPT_MARK)) {
    // An excerpt is not the song's lyrics.
    return undefined;
  }
  let document: Document | undefined;
  if (kept.form === 'richsync') {
    document = richsync(kept.body);
  } else if (kept.form === 'subtitle') {
    document = parseLrc(kept.body);
    if (document.timing === 'unsynced') {
      document = undefined;
    }
  } else {
    document = plainLyrics(kept.body);
  }
  if (!document || isEmpty(document)) {
    return undefined;
  }
  if (kept.language !== undefined) {
    document.language = kept.language;
  }
  const claim: Claim = {};
  const title = stated(kept.track, 'track_name');
  const artist = stated(kept.track, 'artist_name');
  const album = stated(kept.track, 'album_name');
  const isrc = stated(kept.track, 'track_isrc');
  const length = kept.length_s ?? whole(kept.track, 'track_length');
  if (title !== undefined) claim.title = title;
  if (artist !== undefined) claim.artist = artist;
  if (album !== undefined) claim.album = album;
  if (isrc !== undefined) claim.isrc = isrc;
  if (length !== undefined) claim.duration_ms = Math.round(length * 1_000);
  return { claim, document, raw: JSON.stringify(kept) };
}

export class Musixmatch implements Provider {
  readonly id = 'musixmatch';
  readonly name = 'Musixmatch';
  readonly priority: number;
  readonly capabilities: Capabilities = { plain: true, line: true, word: true, syllable: false };
  private readonly http: Http;
  private readonly apiKey: string;
  private readonly base: string;

  constructor(http: Http, options: { apiKey?: string | undefined; priority?: number; base?: string } = {}) {
    this.http = http;
    this.apiKey = (options.apiKey ?? '').trim();
    this.priority = options.priority ?? 2;
    this.base = options.base ?? BASE;
  }

  configured(): boolean {
    return this.apiKey !== '';
  }

  read(raw: string): Candidate | undefined {
    try {
      const kept = JSON.parse(raw) as Kept;
      return isObject(kept) && isObject(kept.track) && typeof kept.body === 'string' ? candidateOf(kept) : undefined;
    } catch {
      return undefined;
    }
  }

  async lookup(track: Track, signal: AbortSignal): Promise<Answer> {
    if (!this.configured()) {
      return failed('Musixmatch has no key');
    }
    const title = track.title.trim();
    const artist = track.artist.trim();
    if (title === '' || artist === '') {
      return { status: 'none' };
    }
    try {
      const match: Array<[string, string]> = [['q_track', title], ['q_artist', artist]];
      if (track.album !== undefined && track.album.trim() !== '') {
        match.push(['q_album', track.album.trim()]);
      }
      if (track.isrc !== undefined && track.isrc.trim() !== '') {
        match.push(['track_isrc', track.isrc.trim()]);
      }
      const matched = await this.call('matcher.track.get', match, signal);
      const found = matched && isObject(matched.track) ? matched.track : undefined;
      if (!found || flag(found, 'instrumental') || flag(found, 'restricted')) {
        return { status: 'none' };
      }
      const id = found.commontrack_id;
      if (typeof id !== 'number' && typeof id !== 'string') {
        return failed('Musixmatch matched a track without an id');
      }
      const seconds = track.duration_ms === undefined ? undefined : Math.round(track.duration_ms / 1_000);
      const by = (prefix: string): Array<[string, string]> => {
        const query: Array<[string, string]> = [['commontrack_id', String(id)]];
        if (seconds !== undefined && seconds > 0) {
          query.push([`f_${prefix}_length`, String(seconds)], [`f_${prefix}_length_max_deviation`, String(MAX_DEVIATION_S)]);
        }
        return query;
      };

      // A form the plan does not include is skipped; the next one may be.
      let refused: Failure | undefined;
      const fetchForm = async (form: Kept['form']): Promise<Candidate | undefined> => {
        try {
          if (form === 'richsync') {
            const body = await this.call('track.richsync.get', by('richsync'), signal);
            const sync = body && isObject(body.richsync) ? body.richsync : undefined;
            const text = sync && !flag(sync, 'restricted') ? stated(sync, 'richsync_body') : undefined;
            return text === undefined ? undefined : candidateOf(keep(found, form, text, whole(sync!, 'richsync_length'), stated(sync!, 'richsync_language') ?? stated(sync!, 'richssync_language')));
          }
          if (form === 'subtitle') {
            const body = await this.call('track.subtitle.get', [...by('subtitle'), ['subtitle_format', 'lrc']], signal);
            const subtitle = body && isObject(body.subtitle) ? body.subtitle : undefined;
            const text = subtitle && !flag(subtitle, 'restricted') ? stated(subtitle, 'subtitle_body') : undefined;
            return text === undefined ? undefined : candidateOf(keep(found, form, text, whole(subtitle!, 'subtitle_length'), stated(subtitle!, 'subtitle_language')));
          }
          const body = await this.call('track.lyrics.get', [['commontrack_id', String(id)]], signal);
          const lyrics = body && isObject(body.lyrics) ? body.lyrics : undefined;
          const text = lyrics && !flag(lyrics, 'restricted') && !flag(lyrics, 'instrumental') ? stated(lyrics, 'lyrics_body') : undefined;
          return text === undefined ? undefined : candidateOf(keep(found, form, text, undefined, stated(lyrics!, 'lyrics_language')));
        } catch (error) {
          if (error instanceof Failure && error.refused) {
            refused = error;
            return undefined;
          }
          throw error;
        }
      };

      const forms: Array<[Kept['form'], string]> = [['richsync', 'has_richsync'], ['subtitle', 'has_subtitles'], ['lyrics', 'has_lyrics']];
      for (const [form, has] of forms) {
        if (!flag(found, has)) {
          continue;
        }
        const one = await fetchForm(form);
        if (one) {
          return { status: 'found', candidates: [one] };
        }
      }
      // Nothing came, and at least one form was refused: that is not "none".
      return refused ? failed(refused.message, refused.retryAfterMs) : { status: 'none' };
    } catch (error) {
      if (error instanceof Failure) {
        return failed(error.message, error.retryAfterMs);
      }
      return failed(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * One method. The body of its answer, or undefined for a 404. The key
   * never appears in an error.
   */
  private async call(method: string, query: Array<[string, string]>, signal: AbortSignal): Promise<Fields | undefined> {
    const url = withQuery(`${this.base}/${method}`, [...query, ['format', 'json'], ['apikey', this.apiKey]]);
    let reply;
    try {
      reply = await this.http.get(url, { Accept: 'application/json' }, signal);
    } catch (error) {
      throw new Failure(`Musixmatch could not be reached for ${method}: ${error instanceof Error ? error.name : 'error'}`);
    }
    if (reply.status === 429 || reply.status === 503) {
      throw new Failure(`Musixmatch is busy (${reply.status})`, Math.min(reply.retryAfterMs ?? 1_000, QUOTA_PAUSE_MS));
    }
    let message: unknown;
    try {
      message = (JSON.parse(reply.body) as Fields).message;
    } catch {
      throw new Failure(`Musixmatch sent what is not JSON to ${method} (${reply.status})`);
    }
    const header = isObject(message) && isObject(message.header) ? message.header : {};
    const status = typeof header.status_code === 'number' ? header.status_code : reply.status;
    const hint = typeof header.hint === 'string' && header.hint !== '' ? `, ${header.hint}` : '';
    switch (status) {
      case 200:
        return isObject(message) && isObject(message.body) ? message.body : {};
      case 404:
        return undefined;
      case 401:
        throw new Failure(`Musixmatch did not accept the key for ${method} (401${hint})`, KEY_PAUSE_MS);
      case 402:
        throw new Failure(`Musixmatch's quota ran out (402${hint})`, QUOTA_PAUSE_MS);
      case 403:
        throw new Failure(`Musixmatch's plan does not include ${method} (403${hint})`, KEY_PAUSE_MS, true);
      default:
        throw new Failure(`Musixmatch answered ${status} to ${method}`);
    }
  }
}

/** The fields of a track that say what it is, and the lyrics as they came. */
function keep(track: Fields, form: Kept['form'], body: string, length: number | undefined, language: string | undefined): Kept {
  const kept: Kept = { track: {}, form, body };
  for (const key of ['commontrack_id', 'track_id', 'track_name', 'artist_name', 'album_name', 'track_isrc', 'track_length']) {
    if (track[key] !== undefined) {
      kept.track[key] = track[key];
    }
  }
  if (length !== undefined) kept.length_s = length;
  if (language !== undefined) kept.language = language;
  return kept;
}
