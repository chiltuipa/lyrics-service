/**
 * AMLL TTML DB, an open collection of lyrics timed by word and checked by
 * hand, kept as files in a public repository.
 *
 * There is no search to call. The repository carries an index, one JSON
 * object per line, saying what song each file is: its names, its artists,
 * its album and, for most, its ISRC. A lookup is two steps:
 *
 * 1. The index is read, once every few hours per running instance, and
 *    kept as lines of text. A lookup only parses the lines that mention the
 *    track's ISRC or its title, so it costs little however long the index.
 * 2. The files of the few entries that could be the song are fetched and
 *    read as TTML.
 *
 * An entry may state several titles (the same song under other names) and
 * several artists. The candidate claims the ones closest to the track asked
 * about; whether that is close enough is the resolver's call, not this
 * provider's.
 *
 * A file's `dur` is where its last line ends, not the length of the audio,
 * so no candidate claims a length.
 */

import { isEmpty } from '../../model/document.ts';
import type { Claim } from '../../model/document.ts';
import { parseTtml } from '../../model/ttml.ts';
import { similarity } from '../../matching/judge.ts';
import type { Track } from '../../matching/judge.ts';
import type { Http } from '../http.ts';
import { failed, variants } from '../provider.ts';
import type { Answer, Candidate, Capabilities, Provider } from '../provider.ts';

export const BASE = 'https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main';
const INDEX = '/metadata/raw-lyrics-index.jsonl';
/** How long the index is used before it is read again. */
export const INDEX_FOR_MS = 6 * 3_600_000;
/** The most files fetched for one track. */
export const MAX_CANDIDATES = 3;
/** The most index lines parsed for one track: a title of one letter is in many. */
const MAX_PARSED = 200;
/** A file name as the index writes them. Anything else is not fetched. */
const FILE = /^[\w.,-]+\.ttml$/;

interface Entry {
  file: string;
  titles: string[];
  artists: string[];
  albums: string[];
  isrcs: string[];
}

/** What is kept of a candidate, enough to read it again. */
interface Kept {
  title?: string;
  artist?: string;
  album?: string;
  isrc?: string;
  ttml: string;
}

/** An index line as an entry, or undefined when it is not one. */
function entryOf(line: string): Entry | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }
  const { metadata, rawLyricFile } = parsed as { metadata?: unknown; rawLyricFile?: unknown };
  if (typeof rawLyricFile !== 'string' || !FILE.test(rawLyricFile) || !Array.isArray(metadata)) {
    return undefined;
  }
  const values = (key: string): string[] => {
    const pair = metadata.find(p => Array.isArray(p) && p[0] === key);
    const list: unknown = Array.isArray(pair) ? pair[1] : undefined;
    return Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(v => v.trim()) : [];
  };
  return { file: rawLyricFile, titles: values('musicName'), artists: values('artists'), albums: values('album'), isrcs: values('isrc').map(i => i.toUpperCase()) };
}

/** The one of some names closest to a name, and how close. */
function closest(names: string[], to: string): { name?: string; score: number } {
  let best: { name?: string; score: number } = { score: 0 };
  for (const name of names) {
    const score = similarity(name, to);
    if (best.name === undefined || score > best.score) {
      best = { name, score };
    }
  }
  return best;
}

/** The candidate for what was kept, or undefined when it has no lyrics. */
function candidateOf(kept: Kept): Candidate | undefined {
  const document = parseTtml(kept.ttml);
  if (!document || isEmpty(document)) {
    return undefined;
  }
  // Where the last line ends is not the length of the audio.
  delete document.duration_ms;
  const claim: Claim = {};
  if (kept.title !== undefined) claim.title = kept.title;
  if (kept.artist !== undefined) claim.artist = kept.artist;
  if (kept.album !== undefined) claim.album = kept.album;
  if (kept.isrc !== undefined) claim.isrc = kept.isrc;
  return { claim, document, raw: JSON.stringify(kept) };
}

export class Amll implements Provider {
  readonly id = 'amll';
  readonly name = 'AMLL TTML DB';
  readonly priority: number;
  readonly capabilities: Capabilities = { plain: true, line: true, word: true, syllable: true };
  private readonly http: Http;
  private readonly now: () => number;
  private readonly headers: Record<string, string>;
  private index: { lines: string[]; lower: string[]; readAt: number } | undefined;

  constructor(http: Http, options: { priority?: number; version?: string; now?: () => number } = {}) {
    this.http = http;
    this.priority = options.priority ?? 3;
    this.now = options.now ?? (() => Date.now());
    this.headers = { 'User-Agent': `Chilpa-Lyrics/${options.version ?? '1.0.0'} (https://chilpa.app)` };
  }

  configured(): boolean {
    return true;
  }

  read(raw: string): Candidate | undefined {
    try {
      const kept = JSON.parse(raw) as Kept;
      return typeof kept === 'object' && kept !== null && typeof kept.ttml === 'string' ? candidateOf(kept) : undefined;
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
    let index;
    try {
      index = await this.lines(signal);
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }

    // 1. The entries that could be the song: its ISRC, or its title.
    const isrc = track.isrc?.trim().toUpperCase();
    const needles = [...new Set(variants(track).map(v => v.title.toLowerCase()))].map(n => JSON.stringify(n).slice(1, -1));
    const picked: Array<{ entry: Entry; rank: number; title?: string; artist?: string; album?: string; isrc?: string }> = [];
    let parsed = 0;
    for (let i = 0; i < index.lower.length; i += 1) {
      const lower = index.lower[i] ?? '';
      const byIsrc = isrc !== undefined && isrc !== '' && lower.includes(isrc.toLowerCase());
      if (!byIsrc && (parsed >= MAX_PARSED || !needles.some(needle => lower.includes(needle)))) {
        continue;
      }
      parsed += 1;
      const entry = entryOf(index.lines[i] ?? '');
      if (!entry) {
        continue;
      }
      const sameRecording = isrc !== undefined && entry.isrcs.includes(isrc);
      const named = closest(entry.titles, title);
      // Artists are several people, or one under several names: the whole
      // list and each name alone are both tried.
      const credited = closest([entry.artists.join(', '), ...entry.artists], artist);
      // Entries that are plainly another song are not worth a request. The
      // resolver still judges whatever is sent.
      if (!sameRecording && (named.score < 0.5 || credited.score < 0.4)) {
        continue;
      }
      const one: (typeof picked)[number] = { entry, rank: (sameRecording ? 10 : 0) + named.score + credited.score };
      if (named.name !== undefined) one.title = named.name;
      if (credited.name !== undefined) one.artist = credited.name;
      const album = track.album === undefined ? entry.albums[0] : closest(entry.albums, track.album).name;
      if (album !== undefined) one.album = album;
      const stated = sameRecording ? isrc : entry.isrcs[0];
      if (stated !== undefined) one.isrc = stated;
      picked.push(one);
    }
    if (picked.length === 0) {
      return { status: 'none' };
    }
    picked.sort((a, b) => b.rank - a.rank);

    // 2. Their files.
    let failure: string | undefined;
    const fetched = await Promise.all(
      picked.slice(0, MAX_CANDIDATES).map(async one => {
        try {
          const reply = await this.http.get(`${BASE}/raw-lyrics/${encodeURIComponent(one.entry.file)}`, this.headers, signal);
          if (reply.status === 404) {
            return undefined;
          }
          if (reply.status !== 200) {
            failure = `AMLL TTML DB answered ${reply.status} for a file`;
            return undefined;
          }
          const kept: Kept = { ttml: reply.body };
          if (one.title !== undefined) kept.title = one.title;
          if (one.artist !== undefined) kept.artist = one.artist;
          if (one.album !== undefined) kept.album = one.album;
          if (one.isrc !== undefined) kept.isrc = one.isrc;
          return candidateOf(kept);
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          return undefined;
        }
      })
    );
    const candidates = fetched.filter((c): c is Candidate => c !== undefined);
    if (candidates.length > 0) {
      return { status: 'found', candidates };
    }
    // A file that could not be fetched may have been the song: not "none".
    return failure === undefined ? { status: 'none' } : failed(failure);
  }

  /**
   * The index as lines, read again when it is old. An index that cannot be
   * read again keeps answering with the one in hand.
   *
   * Each lookup that finds it old reads it itself: a download started for
   * one request is not something another request can wait on everywhere
   * this runs. What is shared is the result.
   */
  private async lines(signal: AbortSignal): Promise<{ lines: string[]; lower: string[] }> {
    if (this.index && this.now() - this.index.readAt < INDEX_FOR_MS) {
      return this.index;
    }
    try {
      await this.readIndex(signal);
    } catch (error) {
      if (!this.index) {
        throw error;
      }
    }
    if (!this.index) {
      throw new Error('AMLL TTML DB has no index');
    }
    return this.index;
  }

  private async readIndex(signal: AbortSignal): Promise<void> {
    const reply = await this.http.get(`${BASE}${INDEX}`, this.headers, signal);
    if (reply.status !== 200) {
      throw new Error(`AMLL TTML DB answered ${reply.status} for its index`);
    }
    const lines = reply.body.split('\n').filter(line => line.trim() !== '');
    if (lines.length === 0 || !entryOf(lines[0] ?? '')) {
      throw new Error('AMLL TTML DB sent an index that cannot be read');
    }
    this.index = { lines, lower: lines.map(line => line.toLowerCase()), readAt: this.now() };
  }
}
