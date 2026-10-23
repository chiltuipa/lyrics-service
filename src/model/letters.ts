/**
 * Letters a provider lost, put back from another provider's text of the
 * same lyrics.
 *
 * Kugou sends Latin-script lyrics without their letters outside ASCII:
 * "Nichts war fr dich" for "Nichts war für dich", in its KRC and its LRC
 * alike (seen 2026-10-22). A line is mended only when another document has
 * a line that is the same text with such letters in it, or the same but for
 * one word. Nothing else in the line changes, its timing stays, and its
 * words are mended with it; a line whose words cannot be mended stays as it
 * came.
 */

import type { Document, Line, Segment } from './document.ts';

/** A letter outside ASCII: what such a provider drops. */
function lost(character: string | undefined): boolean {
  return character !== undefined && character > '\x7f' && /[\p{L}\p{M}]/u.test(character);
}

function same(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && (a === b || a.toLowerCase() === b.toLowerCase());
}

const spaced = (text: string) => text.trim().replace(/\s+/g, ' ');

/** A line as a provider that drops letters would send it, to find its twin. */
function skeleton(text: string): string {
  return Array.from(spaced(text)).filter(c => !lost(c)).join('').toLowerCase();
}

/**
 * `ours` with the letters `theirs` has where ours has none, or undefined
 * when theirs is not ours with letters put back.
 */
export function mended(ours: string, theirs: string): string | undefined {
  const a = Array.from(ours.trim());
  const b = Array.from(spaced(theirs));
  let i = 0;
  let out = '';
  let put = false;
  for (const c of b) {
    if (same(a[i], c)) {
      out += a[i];
      i += 1;
    } else if (lost(c)) {
      out += c;
      put = true;
    } else {
      return undefined;
    }
  }
  return i === a.length && put ? out : undefined;
}

/**
 * `ours` with letters put back word by word from a line that is the same
 * but for one word, or undefined when it is not that close. Kugou also has
 * its own slips ("Nicht ist fr dich" for "Nichts ist für dich"): the word
 * that differs stays as it came, and only lost letters come back.
 */
export function mendedByWords(ours: string, theirs: string): string | undefined {
  const a = spaced(ours).split(' ');
  const b = spaced(theirs).split(' ');
  if (a.length !== b.length || a.length < 3) {
    return undefined;
  }
  let differing = 0;
  let put = false;
  const out = a.map((word, k) => {
    const other = b[k] ?? '';
    if (word.toLowerCase() === other.toLowerCase()) {
      return word;
    }
    const whole = mended(word, other);
    if (whole !== undefined) {
      put = true;
      return whole;
    }
    differing += 1;
    return word;
  });
  return put && differing <= 1 ? out.join(' ') : undefined;
}

/**
 * A line's words with the letters of its mended text: a letter lost before
 * a word's first character, or inside it, is the word's; one lost at a
 * word's end is that word's when a space or the line's end follows.
 */
function mendedWords(segments: Segment[], text: string): Segment[] | undefined {
  const b = Array.from(text);
  let j = 0;
  const out: Segment[] = [];
  for (const segment of segments) {
    while (j < b.length && /\s/.test(b[j] ?? '')) {
      j += 1;
    }
    let word = '';
    for (const c of Array.from(segment.text)) {
      while (j < b.length && !same(c, b[j]) && lost(b[j])) {
        word += b[j];
        j += 1;
      }
      if (!same(c, b[j])) {
        return undefined;
      }
      word += c;
      j += 1;
    }
    let ahead = j;
    while (lost(b[ahead])) {
      ahead += 1;
    }
    if (ahead === b.length || /\s/.test(b[ahead] ?? '')) {
      word += b.slice(j, ahead).join('');
      j = ahead;
    }
    out.push({ ...segment, text: word });
  }
  while (j < b.length && /\s/.test(b[j] ?? '')) {
    j += 1;
  }
  return j === b.length ? out : undefined;
}

/** `document` with the letters the others have put back where its lines lost them. */
export function mendLetters(document: Document, others: Document[]): Document {
  const twins = new Map<string, string[]>();
  const lettered: string[] = [];
  for (const other of others) {
    for (const line of other.lines) {
      const key = skeleton(line.text);
      if (key !== '' && Array.from(line.text).some(lost)) {
        twins.set(key, [...(twins.get(key) ?? []), line.text]);
        lettered.push(line.text);
      }
    }
  }
  if (twins.size === 0) {
    return document;
  }
  let changed = false;
  const lines = document.lines.map((line): Line => {
    // Its twin first, then a line that is the same but for one word.
    const fixes = [...(twins.get(skeleton(line.text)) ?? []).map(theirs => () => mended(line.text, theirs)),
      ...lettered.map(theirs => () => mendedByWords(line.text, theirs))];
    for (const fix of fixes) {
      const text = fix();
      if (text === undefined) {
        continue;
      }
      const segments = line.segments === undefined ? undefined : mendedWords(line.segments, text);
      if (line.segments !== undefined && segments === undefined) {
        continue;
      }
      changed = true;
      return segments === undefined ? { ...line, text } : { ...line, text, segments };
    }
    return line;
  });
  return changed ? { ...document, lines } : document;
}
