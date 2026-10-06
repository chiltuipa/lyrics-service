/**
 * QQ Music, through the endpoints of its web player that answer anybody:
 * no account, no key and no signed request.
 *
 * The order, five requests for most tracks and never more than six:
 *
 * 1. The search-box suggestions (`smartbox_new.fcg`) for "artist title":
 *    a few songs, each with its id, its name and its singer.
 * 2. For the first two, at once: the song's record
 *    (`fcg_play_single_song.fcg`), which says its length and its album,
 *    and its lyrics (`fcg_query_lyric_new.fcg`): LRC timed by line and,
 *    for some songs, a translation into Chinese with the same stamps.
 *
 * The lyrics endpoint answers only when the request says it comes from
 * y.qq.com, so it carries that Referer and nothing else of a browser.
 *
 * QQ Music also has lyrics timed by word (QRC) and a fuller search. Both sit
 * behind signed requests; they are not used here.
 */

import { isEmpty } from '../../model/document.ts';
import type { Claim } from '../../model/document.ts';
import { layerFromLrc, withLayer } from '../../model/layers.ts';
import { parseLrc } from '../../model/lrc.ts';
import type { Track } from '../../matching/judge.ts';
import { withQuery } from '../http.ts';
import type { Http } from '../http.ts';
import { withoutClosingCredits } from '../credits.ts';
import { withoutHeadings } from '../kugou/headings.ts';
import { failed, variants } from '../provider.ts';
import type { Answer, Candidate, Capabilities, Provider } from '../provider.ts';

export const BASE = 'https://c.y.qq.com';
/** The most songs whose lyrics are fetched for one track. */
export const MAX_CANDIDATES = 2;
const REFERER = 'https://y.qq.com/';
/** The longest wait QQ Music may ask for that is passed on. */
const MAX_RETRY_MS = 3_600_000;
/** The code the lyrics endpoint answers for a song that has none. */
const NO_LYRICS = -1901;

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

const ENTITIES: Record<string, string> = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>', nbsp: ' ' };

/** Lyrics come escaped for a page; this is their text. */
function unescaped(text: string): string {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith('#x') || name.startsWith('#X')) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith('#')) return String.fromCodePoint(Number(name.slice(1)));
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** What is kept of a song: what it says it is, and its lyrics as they came. */
interface Kept {
  name?: string;
  singer?: string;
  album?: string;
  interval_s?: number;
  lyric: string;
  trans?: string;
}

function candidateOf(kept: Kept): Candidate | undefined {
  const read = parseLrc(unescaped(kept.lyric));
  if (isEmpty(read)) {
    return undefined;
  }
  let document = withoutClosingCredits(withoutHeadings(read, { title: kept.name, artist: kept.singer }));
  if (kept.trans !== undefined && document.timing !== 'unsynced') {
    // A line the translation leaves untranslated is written `//`.
    const translated = unescaped(kept.trans).split('\n').filter(line => !/\]\s*\/\/\s*$/.test(line)).join('\n');
    document = withLayer(document, layerFromLrc(document, 'translation', 'zh', translated));
  }
  const claim: Claim = {};
  if (kept.name !== undefined) claim.title = kept.name;
  if (kept.singer !== undefined) claim.artist = kept.singer;
  if (kept.album !== undefined) claim.album = kept.album;
  if (kept.interval_s !== undefined) claim.duration_ms = Math.round(kept.interval_s * 1_000);
  return { claim, document, raw: JSON.stringify(kept) };
}

export class QQMusic implements Provider {
  readonly id = 'qq';
  readonly name = 'QQ Music';
  readonly priority: number;
  readonly capabilities: Capabilities = { plain: true, line: true, word: false, syllable: false };
  private readonly http: Http;
  private readonly userAgent: string;

  constructor(http: Http, options: { priority?: number; version?: string } = {}) {
    this.http = http;
    this.priority = options.priority ?? 5;
    this.userAgent = `Chilpa-Lyrics/${options.version ?? '1.0.0'} (https://chilpa.app)`;
  }

  configured(): boolean {
    return true;
  }

  read(raw: string): Candidate | undefined {
    try {
      const kept = JSON.parse(raw) as Kept;
      return isObject(kept) && typeof kept.lyric === 'string' ? candidateOf(kept) : undefined;
    } catch {
      return undefined;
    }
  }

  async lookup(track: Track, signal: AbortSignal): Promise<Answer> {
    if (track.title.trim() === '' || track.artist.trim() === '') {
      return { status: 'none' };
    }
    try {
      // 1. The songs, with the names as written and then the barest.
      const ways = variants(track);
      let songs: Fields[] = [];
      const tried: string[] = [];
      for (const way of [ways[0], ways.at(-1)]) {
        const key = way ? `${way.artist.trim()} ${way.title.trim()}` : '';
        if (key === '' || tried.includes(key)) {
          continue;
        }
        tried.push(key);
        const found = await this.call('/splcloud/fcgi-bin/smartbox_new.fcg', [['key', key], ['format', 'json']], false, signal);
        if (found.code !== 0) {
          throw new Failure(`QQ Music refused the search (${String(found.code)})`);
        }
        const list = isObject(found.data) && isObject(found.data.song) ? found.data.song.itemlist : undefined;
        songs = (Array.isArray(list) ? list : []).filter(isObject).filter(s => stated(s, 'mid') !== undefined);
        if (songs.length > 0) {
          break;
        }
      }
      if (songs.length === 0) {
        return { status: 'none' };
      }

      // 2. Their records and their lyrics.
      const candidates: Candidate[] = [];
      let failure: Failure | undefined;
      for (const song of songs.slice(0, MAX_CANDIDATES)) {
        const mid = stated(song, 'mid') ?? '';
        try {
          const [kept, record] = await Promise.all([this.lyrics(mid, signal), this.record(mid, signal)]);
          if (!kept) {
            continue;
          }
          const name = (record && (stated(record, 'title') ?? stated(record, 'name'))) ?? stated(song, 'name');
          const singers = record && Array.isArray(record.singer) ? record.singer.filter(isObject).map(s => stated(s, 'name')).filter((n): n is string => n !== undefined) : [];
          const singer = singers.length > 0 ? singers.join(', ') : stated(song, 'singer');
          const album = record && isObject(record.album) ? stated(record.album, 'name') : undefined;
          if (name !== undefined) kept.name = name;
          if (singer !== undefined) kept.singer = singer;
          if (album !== undefined) kept.album = album;
          if (record && typeof record.interval === 'number' && record.interval > 0) kept.interval_s = record.interval;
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
      // Songs were listed and their lyrics could not be asked for: not "none".
      return failure ? failed(failure.message, failure.retryAfterMs) : { status: 'none' };
    } catch (error) {
      if (error instanceof Failure) {
        return failed(error.message, error.retryAfterMs);
      }
      return failed(error instanceof Error ? error.message : String(error));
    }
  }

  /** A song's lyrics as they come, or undefined when it has none. */
  private async lyrics(mid: string, signal: AbortSignal): Promise<Kept | undefined> {
    const body = await this.call('/lyric/fcgi-bin/fcg_query_lyric_new.fcg', [['songmid', mid], ['format', 'json'], ['nobase64', '1']], true, signal);
    if (body.retcode === NO_LYRICS) {
      return undefined;
    }
    if (body.retcode !== 0) {
      throw new Failure(`QQ Music refused the lyrics (${String(body.retcode)})`);
    }
    const lyric = stated(body, 'lyric');
    if (lyric === undefined) {
      return undefined;
    }
    const trans = stated(body, 'trans');
    return trans === undefined ? { lyric } : { lyric, trans };
  }

  /**
   * A song's record: its names, its album and its length. Undefined when
   * it cannot be had; the lyrics are then judged on the search's names.
   */
  private async record(mid: string, signal: AbortSignal): Promise<Fields | undefined> {
    try {
      const body = await this.call('/v8/fcg-bin/fcg_play_single_song.fcg', [['songmid', mid], ['format', 'json']], false, signal);
      const first = Array.isArray(body.data) ? body.data[0] : undefined;
      return body.code === 0 && isObject(first) ? first : undefined;
    } catch (error) {
      if (error instanceof Failure) {
        return undefined;
      }
      throw error;
    }
  }

  /** One GET. QQ Music says how it went in the body, next to the HTTP status. */
  private async call(path: string, query: Array<[string, string]>, fromItsPage: boolean, signal: AbortSignal): Promise<Fields> {
    const headers: Record<string, string> = { 'User-Agent': this.userAgent, Accept: 'application/json' };
    if (fromItsPage) {
      headers.Referer = REFERER;
    }
    let reply;
    try {
      reply = await this.http.get(withQuery(`${BASE}${path}`, query), headers, signal);
    } catch (error) {
      throw new Failure(`QQ Music could not be reached: ${error instanceof Error ? error.message : 'error'}`);
    }
    if (reply.status === 429 || reply.status === 503) {
      throw new Failure(`QQ Music is busy (${reply.status})`, Math.min(reply.retryAfterMs ?? 1_000, MAX_RETRY_MS));
    }
    if (reply.status !== 200) {
      throw new Failure(`QQ Music answered ${reply.status}`);
    }
    try {
      const body: unknown = JSON.parse(reply.body);
      if (isObject(body)) {
        return body;
      }
    } catch {
      // Falls through to the failure below.
    }
    throw new Failure('QQ Music sent what is not JSON');
  }
}
