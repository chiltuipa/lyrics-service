/**
 * Whether some lyrics belong to a track. A port of Chilpa's own judge, so
 * the service and the player agree on what "the same song" means.
 *
 * The guards, in order:
 *
 * 1. The ISRC decides when both sides have one. Equal is the same
 *    recording; different is another one, however alike the names.
 * 2. Timed lyrics must fit the track: within two seconds of its length.
 *    Text without timings only has to be the same song.
 * 3. Lyrics still singing well after the track ends are another recording.
 * 4. Names are compared after folding: case, accents, punctuation, "feat."
 *    and what is in brackets do not make another song.
 *
 * The score weighs title and artist fully, the album less and the length as
 * much as the title, in steps.
 */

import { level } from '../model/document.ts';
import type { Claim, Document } from '../model/document.ts';

/** What is known about the track somebody is playing. */
export interface Track {
  title: string;
  artist: string;
  album?: string;
  duration_ms?: number;
  isrc?: string;
  mbid?: string;
}

/** The widest difference in length timed lyrics may have. */
export const TIMED_TOLERANCE_MS = 2_000;
/** How long after the track's end lyrics may still be singing. */
export const OVERRUN_MS = 10_000;
/** The lowest score that is still the same song. */
export const ACCEPT = 0.7;

export type Verdict =
  | { kind: 'exact'; score: 1 }
  | { kind: 'likely'; score: number }
  | { kind: 'rejected'; score: 0 };

const REJECTED: Verdict = { kind: 'rejected', score: 0 };

export function accepted(verdict: Verdict): boolean {
  return verdict.kind !== 'rejected';
}

const ACCENTS: Record<string, string> = {};
for (const [plain, accented] of [
  ['a', 'áàâäãåāăą'], ['e', 'éèêëēėęě'], ['i', 'íìîïīįı'], ['o', 'óòôöõøōő'], ['u', 'úùûüūůűų'],
  ['y', 'ýÿ'], ['n', 'ñńň'], ['c', 'çćč'], ['s', 'śšş'], ['z', 'źżž'],
  ['r', 'ř'], ['l', 'ł'], ['d', 'ď'], ['t', 'ť'], ['g', 'ğ']
] as const) {
  for (const letter of accented) {
    ACCENTS[letter] = plain;
  }
}

const ALPHANUMERIC = /[\p{Alphabetic}\p{N}]/u;

/**
 * Lowercase, without accents, without what is in brackets, without "feat."
 * and its guests, with punctuation made space and spaces collapsed.
 */
export function fold(text: string): string {
  let kept = '';
  let depth = 0;
  for (const c of text.toLowerCase()) {
    if (c === '(' || c === '[' || c === '{') {
      depth += 1;
    } else if (c === ')' || c === ']' || c === '}') {
      depth = Math.max(depth - 1, 0);
    } else if (depth === 0) {
      kept += c;
    }
  }
  // What follows a dash is usually an edition: "Song - Remastered 2011".
  for (const marker of [' - remaster', ' - live', ' - mono', ' - stereo', ' - single', ' - radio edit', ' - edit']) {
    const i = kept.indexOf(marker);
    if (i >= 0) {
      kept = kept.slice(0, i);
    }
  }
  for (const guest of [' feat. ', ' feat ', ' ft. ', ' featuring ']) {
    const i = kept.indexOf(guest);
    if (i >= 0) {
      kept = kept.slice(0, i);
    }
  }
  let plain = '';
  for (const c of kept) {
    const bare = ACCENTS[c] ?? c;
    plain += ALPHANUMERIC.test(bare) ? bare : ' ';
  }
  return plain.split(/\s+/).filter(Boolean).join(' ');
}

/** How many letters have to change to turn one text into the other. */
export function editDistance(a: string, b: string): number {
  const to = Array.from(b);
  const row = Array.from({ length: to.length + 1 }, (_, i) => i);
  Array.from(a).forEach((ca, i) => {
    let diagonal = row[0] ?? 0;
    row[0] = i + 1;
    to.forEach((cb, j) => {
      const above = row[j + 1] ?? 0;
      row[j + 1] = Math.min(above + 1, (row[j] ?? 0) + 1, diagonal + (ca === cb ? 0 : 1));
      diagonal = above;
    });
  });
  return row[to.length] ?? 0;
}

/** How alike two titles are, from 0 to 1, after folding. */
export function similarity(left: string, right: string): number {
  const a = fold(left);
  const b = fold(right);
  if (a === '' || b === '') {
    return 0;
  }
  if (a === b) {
    return 1;
  }
  const edit = 1 - editDistance(a, b) / Math.max(Array.from(a).length, Array.from(b).length);
  // One title inside the other ("Song" and "Song Part 2") is close but not
  // the same: below an exact match, above a typo.
  const contained = a.includes(b) || b.includes(a) ? 0.8 : 0;
  return Math.max(edit, contained);
}

const SEPARATORS = [' feat.', ' feat ', ' ft.', ' ft ', ' featuring ', ' & ', ', ', ' x ', ' and ', ' with ', '; ', ' / '];

/** The first artist of a credit: "Someone feat. Other" is still Someone. */
export function mainArtist(name: string): string {
  const lower = name.toLowerCase();
  let cut = name.length;
  for (const separator of SEPARATORS) {
    const i = lower.indexOf(separator);
    if (i >= 0) {
      cut = Math.min(cut, i);
    }
  }
  return name.slice(0, cut).trim();
}

function artistSimilarity(a: string, b: string): number {
  return Math.max(similarity(a, b), similarity(mainArtist(a), mainArtist(b)));
}

/** From 1 for the same length down to 0 past a few seconds. */
function lengthScore(differenceMs: number): number {
  if (differenceMs < 300) return 1;
  if (differenceMs < 700) return 0.9;
  if (differenceMs < 1_500) return 0.75;
  if (differenceMs < 3_500) return 0.45;
  return 0;
}

/** Lyrics still singing well after the track has ended. */
function overruns(track: Track, document: Document): boolean {
  if (track.duration_ms === undefined) {
    return false;
  }
  let last: number | undefined;
  for (const line of document.lines) {
    if (line.start_ms !== undefined && (last === undefined || line.start_ms > last)) {
      last = line.start_ms;
    }
  }
  return last !== undefined && last > track.duration_ms + OVERRUN_MS;
}

const stated = (text: string | undefined) => (text !== undefined && text.trim() !== '' ? text.trim() : undefined);

/** Judges whether a document, claiming to be `claim`, belongs to `track`. */
export function judge(track: Track, claim: Claim, document: Document): Verdict {
  // Search metadata cannot override a downloaded document naming another song.
  const embeddedTitle = stated(document.title);
  if (track.title.trim() !== '' && embeddedTitle !== undefined && similarity(track.title, embeddedTitle) < 0.5) {
    return REJECTED;
  }
  const ours = stated(track.isrc);
  const theirs = stated(claim.isrc);
  if (ours !== undefined && theirs !== undefined) {
    if (ours.toUpperCase() !== theirs.toUpperCase()) {
      return REJECTED;
    }
    return overruns(track, document) ? REJECTED : { kind: 'exact', score: 1 };
  }
  if (overruns(track, document)) {
    return REJECTED;
  }
  const theirLength = claim.duration_ms ?? document.duration_ms;
  const length = track.duration_ms !== undefined && theirLength !== undefined ? Math.abs(track.duration_ms - theirLength) : undefined;
  if (level(document.timing) > level('unsynced') && length !== undefined && length > TIMED_TOLERANCE_MS) {
    return REJECTED;
  }

  const theirTitle = claim.title ?? document.title;
  const theirArtist = claim.artist ?? document.artist;
  if (theirTitle === undefined || theirArtist === undefined) {
    // A candidate that does not say what song it is cannot be trusted on
    // its length alone.
    return REJECTED;
  }
  const title = similarity(track.title, theirTitle);
  const artist = artistSimilarity(track.artist, theirArtist);
  let weighted = title + artist;
  let weights = 2;
  if (track.album !== undefined && claim.album !== undefined) {
    weighted += 0.4 * similarity(track.album, claim.album);
    weights += 0.4;
  }
  if (length !== undefined && document.timing !== 'unsynced') {
    weighted += lengthScore(length);
    weights += 1;
  }
  const score = weighted / weights;
  // A title that is plainly another song sinks the candidate whatever the
  // rest says: two songs on one album share artist, album and often length.
  if (title < 0.5 || artist < 0.4 || score < ACCEPT) {
    return REJECTED;
  }
  return { kind: 'likely', score };
}
