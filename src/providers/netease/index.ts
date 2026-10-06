/**
 * NetEase Cloud Music, through the two addresses it answers without an
 * account: a search and a song's lyrics.
 *
 * One lookup, two rounds:
 *
 * 1. `/api/search/get` with the title and the artist as written, and then
 *    with the barest names if that found nothing.
 * 2. `/api/song/lyric` for at most three results at once, the closest in
 *    length first when the track's length is known.
 *
 * A song brings the finest form it has: its lyrics by word (`yrc`), else its
 * LRC by line. The Chinese translation and the romanization, when there are
 * any, are laid over the document as layers; each form has its own, timed
 * like it.
 *
 * NetEase answers HTTP 200 and puts the real status in `code`. Anything
 * but 200 there is a refusal, and a failure: this provider cannot say
 * whether lyrics exist. A song that says it has no lyrics, or is music with
 * no words, is simply not a candidate.
 *
 * Nothing here signs a request, carries a cookie or says it is anything
 * other than this service. If NetEase stops answering that, this provider
 * fails and the others answer.
 */

import { isEmpty } from '../../model/document.ts';
import type { Claim, Credit, Document } from '../../model/document.ts';
import { layerFromLrc, withLayer } from '../../model/layers.ts';
import { parseLrc } from '../../model/lrc.ts';
import type { Track } from '../../matching/judge.ts';
import { withQuery } from '../http.ts';
import type { Http } from '../http.ts';
import { failed, variants } from '../provider.ts';
import type { Answer, Candidate, Capabilities, Provider } from '../provider.ts';
import { withoutClosingCredits } from '../credits.ts';
import { withoutCredits, yrc } from './yrc.ts';

export const BASE = 'https://music.163.com';
/** The most songs whose lyrics are asked for. */
export const MAX_SONGS = 3;
/** The most results read from a search. */
const SEARCHED = 10;
/** The longest wait NetEase may ask for that is passed on. */
const MAX_RETRY_MS = 3_600_000;

/** The forms of lyrics an answer can carry. */
const FORMS = ['lrc', 'tlyric', 'romalrc', 'yrc', 'ytlrc', 'yromalrc'] as const;
type Form = (typeof FORMS)[number];

interface Song {
  id: number;
  name: string;
  artists: string[];
  album?: string;
  duration?: number;
}

/** What is kept of a song, enough to read its lyrics again. */
interface Kept {
  song: Song;
  lyrics: Partial<Record<Form, string>>;
}

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const stated = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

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

/** A search result as a song, or undefined when it does not say what it is. */
function songOf(value: unknown): Song | undefined {
  if (!isObject(value) || typeof value.id !== 'number') {
    return undefined;
  }
  const name = stated(value.name);
  const artists = (Array.isArray(value.artists) ? value.artists : []).map(a => (isObject(a) ? stated(a.name) : undefined)).filter((a): a is string => a !== undefined);
  if (name === undefined || artists.length === 0) {
    return undefined;
  }
  const song: Song = { id: value.id, name, artists };
  const album = isObject(value.album) ? stated(value.album.name) : undefined;
  if (album !== undefined) {
    song.album = album;
  }
  if (typeof value.duration === 'number' && value.duration > 0) {
    song.duration = Math.round(value.duration);
  }
  return song;
}

/** The forms of lyrics an answer carries, as they came. */
function formsOf(answer: Fields): Kept['lyrics'] {
  const lyrics: Kept['lyrics'] = {};
  // Music with no words, and a song nobody has written the lyrics of.
  if (answer.pureMusic === true || answer.nolyric === true || answer.uncollected === true) {
    return lyrics;
  }
  for (const form of FORMS) {
    const text = isObject(answer[form]) ? stated((answer[form] as Fields).lyric) : undefined;
    if (text !== undefined) {
      lyrics[form] = text;
    }
  }
  return lyrics;
}

/** The candidate for what was kept, or undefined when it has no lyrics. */
function candidateOf(kept: Kept): Candidate | undefined {
  const { song, lyrics } = kept;
  let document: Document | undefined = lyrics.yrc === undefined ? undefined : yrc(lyrics.yrc);
  // Each form has its own translation and romanization, timed like it. The
  // LRC's are tried over the words too: only lines that coincide land.
  let translation = lyrics.ytlrc ?? lyrics.tlyric;
  let romanization = lyrics.yromalrc ?? lyrics.romalrc;
  if (!document && lyrics.lrc !== undefined) {
    const { lrc, credits } = withoutCredits(lyrics.lrc);
    document = parseLrc(lrc);
    if (credits.length > 0) {
      document.credits = credits;
    }
    translation = lyrics.tlyric;
    romanization = lyrics.romalrc;
  }
  if (!document || isEmpty(document)) {
    return undefined;
  }
  // Who played what, appended as if it were sung.
  document = withoutClosingCredits(document);
  if (document.credits) {
    document.credits = unique(document.credits);
  }
  if (translation !== undefined) {
    document = withLayer(document, layerFromLrc(document, 'translation', 'zh', withoutCredits(translation).lrc, 'netease'));
  }
  if (romanization !== undefined) {
    document = withLayer(document, layerFromLrc(document, 'romanization', 'und-Latn', withoutCredits(romanization).lrc, 'netease'));
  }
  const claim: Claim = { title: song.name, artist: song.artists.join(', ') };
  if (song.album !== undefined) claim.album = song.album;
  if (song.duration !== undefined) claim.duration_ms = song.duration;
  return { claim, document, raw: JSON.stringify(kept) };
}

function unique(credits: Credit[]): Credit[] {
  return credits.filter((credit, i) => credits.findIndex(c => c.name === credit.name && c.role === credit.role) === i);
}

export class Netease implements Provider {
  readonly id = 'netease';
  readonly name = 'NetEase Cloud Music';
  readonly priority: number;
  readonly capabilities: Capabilities = { plain: true, line: true, word: true, syllable: false };
  private readonly http: Http;
  private readonly userAgent: string;

  constructor(http: Http, options: { priority?: number; version?: string } = {}) {
    this.http = http;
    this.priority = options.priority ?? 4;
    this.userAgent = `Chilpa-Lyrics/${options.version ?? '1.0.0'} (https://chilpa.app)`;
  }

  configured(): boolean {
    return true;
  }

  read(raw: string): Candidate | undefined {
    try {
      const kept = JSON.parse(raw) as Kept;
      return isObject(kept) && isObject(kept.song) && Array.isArray(kept.song.artists) && isObject(kept.lyrics) ? candidateOf(kept) : undefined;
    } catch {
      return undefined;
    }
  }

  async lookup(track: Track, signal: AbortSignal): Promise<Answer> {
    if (track.title.trim() === '' || track.artist.trim() === '') {
      return { status: 'none' };
    }
    try {
      // 1. The search, with the names as written and then the barest ones.
      const ways = variants(track);
      const asked: string[] = [];
      let songs: Song[] = [];
      for (const way of [ways[0], ways.at(-1)]) {
        const words = way ? `${way.title} ${way.artist}` : '';
        if (!way || asked.includes(words)) {
          continue;
        }
        asked.push(words);
        const answer = await this.get('/api/search/get', [['s', words], ['type', '1'], ['limit', String(SEARCHED)], ['offset', '0']], signal);
        const result = isObject(answer.result) ? answer.result : {};
        songs = (Array.isArray(result.songs) ? result.songs : []).map(songOf).filter((s): s is Song => s !== undefined);
        if (songs.length > 0) {
          break;
        }
      }
      if (songs.length === 0) {
        return { status: 'none' };
      }
      const length = track.duration_ms;
      if (length !== undefined) {
        const distance = (song: Song) => (song.duration === undefined ? Number.MAX_SAFE_INTEGER : Math.abs(song.duration - length));
        songs.sort((a, b) => distance(a) - distance(b));
      }

      // 2. Their lyrics, at once.
      const answers = await Promise.allSettled(
        songs.slice(0, MAX_SONGS).map(async song => {
          const answer = await this.get('/api/song/lyric', [['id', String(song.id)], ['lv', '1'], ['kv', '1'], ['tv', '-1'], ['rv', '-1'], ['yv', '1']], signal);
          return candidateOf({ song, lyrics: formsOf(answer) });
        })
      );
      const candidates: Candidate[] = [];
      let refused: unknown;
      for (const answer of answers) {
        if (answer.status === 'rejected') {
          refused ??= answer.reason;
        } else if (answer.value) {
          candidates.push(answer.value);
        }
      }
      if (candidates.length > 0) {
        return { status: 'found', candidates };
      }
      if (refused !== undefined) {
        throw refused;
      }
      return { status: 'none' };
    } catch (error) {
      if (error instanceof Failure) {
        return failed(error.message, error.retryAfterMs);
      }
      return failed(error instanceof Error ? error.message : String(error));
    }
  }

  /** One GET. The body of its answer, when NetEase did not refuse it. */
  private async get(path: string, query: Array<[string, string]>, signal: AbortSignal): Promise<Fields> {
    const reply = await this.http.get(withQuery(`${BASE}${path}`, query), { 'User-Agent': this.userAgent, Accept: 'application/json' }, signal);
    if (reply.status === 429 || reply.status === 503) {
      throw new Failure(`NetEase is busy (${reply.status})`, Math.min(reply.retryAfterMs ?? 1_000, MAX_RETRY_MS));
    }
    if (reply.status !== 200) {
      throw new Failure(`NetEase answered ${reply.status}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(reply.body);
    } catch {
      throw new Failure('NetEase sent what is not JSON');
    }
    if (!isObject(body) || body.code !== 200) {
      const code = isObject(body) && (typeof body.code === 'number' || typeof body.code === 'string') ? body.code : 'no code';
      throw new Failure(`NetEase refused the request (${code})`, reply.retryAfterMs === undefined ? undefined : Math.min(reply.retryAfterMs, MAX_RETRY_MS));
    }
    return body;
  }
}
