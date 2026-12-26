/**
 * What the service remembers, behind an interface the resolver can use
 * without knowing where the rows live: memory, D1, SQLite or anything else.
 *
 * One row per identity and provider: the best candidate that provider gave
 * for that track, or the fact that it had none. Keeping every provider's
 * answer, not only the winner, lets the resolver ask again only whoever has
 * not answered yet and rank what it already has.
 *
 * - The key says what song it is: the ISRC when the track has one; the
 *   folded artist and title otherwise, next to the length in whole seconds.
 * - A row keeps what it was found for, and a read is judged again against
 *   the track asked about.
 * - "None" is remembered for a while and a failure never: nobody calls
 *   `putNone` for a provider that failed.
 * - What a provider sent is kept as it came, with the version of the reader
 *   that read it, so a better reader can read it again without asking.
 */

import type { Claim, Document } from '../model/document.ts';
import { fold } from '../matching/judge.ts';
import type { Track } from '../matching/judge.ts';

/** The version of the readers that turn a provider's answer into a document. */
export const PARSER_VERSION = 7;

export interface Identity {
  key: string;
  /** The length in whole seconds; far below zero when it is unknown. */
  bucket: number;
}

export interface Found {
  claim: Claim;
  document: Document;
  raw?: string;
}

export interface Row {
  provider: string;
  bucket: number;
  /** The best candidate the provider gave, or undefined for "none". */
  found?: Found;
  /** The reader version the document was made with. */
  parser: number;
  /** Seconds since the epoch. */
  fetchedAt: number;
  /** When the song was last asked for, give or take `USED_EVERY_S`. */
  usedAt: number;
}

/** How long a provider's "none" is believed. */
export const NONE_FOR_S = 2 * 24 * 3_600;
/** How old the date a song was last asked for gets before it is written again. */
export const USED_EVERY_S = 7 * 24 * 3_600;

export interface LyricsCache {
  readonly parserVersion: number;
  /** Rows for that song within two seconds of its length, closest first. */
  get(identity: Identity): Promise<Row[]>;
  putFound(identity: Identity, provider: string, found: Found): Promise<void>;
  putNone(provider: string, identity: Identity): Promise<void>;
  /** Dates the song's lyrics as asked for now. What nobody asks for goes first when room is needed. */
  touch(identity: Identity): Promise<void>;
  /** Forgets a song, or only what one provider said about it. */
  invalidate(identity: Identity, provider?: string): Promise<void>;
}

/** How far apart in seconds two lengths may be and still share rows. */
export const BUCKET_TOLERANCE = 2;

export function identityOf(track: Track): Identity {
  const bucket = track.duration_ms === undefined ? -1_000 : Math.floor((track.duration_ms + 500) / 1_000);
  const isrc = track.isrc?.trim();
  if (isrc) {
    return { key: `isrc:${isrc.toUpperCase()}`, bucket };
  }
  return { key: `song:${fold(track.artist)}\u001f${fold(track.title)}`, bucket };
}
