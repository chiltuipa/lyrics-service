/**
 * What every lyrics provider looks like to the resolver.
 *
 * A provider answers exactly one of three things, and the difference is
 * kept all the way to the HTTP answer:
 *
 * - found: one or more candidates, each saying what recording it is for.
 *   The provider never decides its result is the right song; the resolver
 *   judges every candidate.
 * - none: it looked and it has nothing. Only this may be remembered as
 *   "no lyrics".
 * - failed: it could not look (credentials, network, 429, 5xx, a timeout,
 *   an answer it could not read). Never remembered, asked again later.
 */

import type { Claim, Document, Timing } from '../model/document.ts';
import type { Track } from '../matching/judge.ts';

export interface Candidate {
  claim: Claim;
  document: Document;
  /** What the provider sent, as it came, so a later reader can read it again. */
  raw?: string;
}

export type Answer =
  | { status: 'found'; candidates: Candidate[] }
  | { status: 'none' }
  | { status: 'failed'; error: string; retryAfterMs?: number };

/** What a provider can bring at its best. */
export interface Capabilities {
  plain: boolean;
  line: boolean;
  word: boolean;
  syllable: boolean;
}

export function finest(capabilities: Capabilities): Timing {
  if (capabilities.syllable) return 'syllable';
  if (capabilities.word) return 'word';
  if (capabilities.line) return 'line';
  return 'unsynced';
}

export interface Provider {
  readonly id: string;
  /** What a screen shows next to the lyrics. */
  readonly name: string;
  /** 1 wins a tie against 2. Identity and timing are decided before it. */
  readonly priority: number;
  readonly capabilities: Capabilities;
  /**
   * Its Latin-script lyrics come without the letters outside ASCII ("für"
   * as "fr"). When it wins, the answer waits for another provider's text,
   * and the letters are put back from it (`model/letters.ts`).
   */
  readonly dropsLetters?: boolean;
  /** False while it lacks what it needs to work, such as its key. */
  configured(): boolean;
  lookup(track: Track, signal: AbortSignal): Promise<Answer>;
  /** Reads again what it once kept as `raw`, or undefined when it cannot. */
  read(raw: string): Candidate | undefined;
}

export function failed(error: string, retryAfterMs?: number): Answer {
  return retryAfterMs === undefined ? { status: 'failed', error } : { status: 'failed', error, retryAfterMs };
}

/**
 * Other ways of writing a track's names, tried in order until one finds
 * something: as written, the title without what is in brackets, and that
 * title with the first artist alone. At most three, never a repeat.
 */
export function variants(track: Track): Array<{ title: string; artist: string }> {
  const out: Array<{ title: string; artist: string }> = [];
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const push = (title: string, artist: string) => {
    if (title.trim() !== '' && !out.some(v => same(v.title, title) && same(v.artist, artist))) {
      out.push({ title, artist });
    }
  };
  push(track.title, track.artist);
  const bare = withoutBrackets(track.title);
  push(bare, track.artist);
  push(bare, firstArtist(track.artist));
  return out.slice(0, 3);
}

function withoutBrackets(title: string): string {
  let out = '';
  let depth = 0;
  for (const c of title) {
    if (c === '(' || c === '[') {
      depth += 1;
    } else if (c === ')' || c === ']') {
      depth = Math.max(depth - 1, 0);
    } else if (depth === 0) {
      out += c;
    }
  }
  return out.split(/\s+/).filter(Boolean).join(' ');
}

function firstArtist(artist: string): string {
  const lower = artist.toLowerCase();
  let cut = artist.length;
  for (const separator of [' feat.', ' feat ', ' ft.', ' featuring ', ' & ', ', ', ' x ']) {
    const i = lower.indexOf(separator);
    if (i >= 0) {
      cut = Math.min(cut, i);
    }
  }
  return artist.slice(0, cut).trim();
}
