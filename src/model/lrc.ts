/**
 * The LRC format, plain and enhanced. A port of Chilpa's own reader, rule
 * for rule, so a provider's LRC becomes the same document on both sides:
 *
 * - A line can carry several stamps; it comes out once for each.
 * - Stamps come as `mm:ss`, `mm:ss.x`, `mm:ss.xx` and `mm:ss.xxx`.
 * - Enhanced LRC times each word with `<mm:ss.xx>` inside the line. Those
 *   stamps are timing, not text.
 * - A stamp with no words ends the voice: it closes the line before it.
 * - Header tags (`[ti:]`, `[ar:]`, `[offset:]`, `[length:]`) are not lyrics.
 * - A text without a single stamp is still lyrics, just unsynced.
 */

import { SCHEMA, finish, plain } from './document.ts';
import type { Document, Line, Segment } from './document.ts';

const UINT = /^\+?\d+$/;

/** `mm:ss`, `mm:ss.x`, `mm:ss.xx` or `mm:ss.xxx`, in milliseconds. */
export function time(text: string): number | undefined {
  const colon = text.indexOf(':');
  if (colon < 0) {
    return undefined;
  }
  const minutes = text.slice(0, colon).trim();
  const rest = text.slice(colon + 1);
  const cut = rest.search(/[.:]/);
  const seconds = (cut < 0 ? rest : rest.slice(0, cut)).trim();
  if (!UINT.test(minutes) || !UINT.test(seconds)) {
    return undefined;
  }
  let millis = 0;
  if (cut >= 0) {
    const fraction = rest.slice(cut + 1).trim();
    if (!/^\d+$/.test(fraction)) {
      return undefined;
    }
    // Only the first three digits count.
    const digits = fraction.slice(0, 3);
    millis = Number(digits) * (digits.length === 1 ? 100 : digits.length === 2 ? 10 : 1);
  }
  const total = Number(minutes) * 60_000 + Number(seconds) * 1_000 + millis;
  return total <= 0xffff_ffff ? total : undefined;
}

/** The stamps a line starts with, and what is left after them. */
function labelsOf(line: string): [number[], string] {
  const labels: number[] = [];
  let rest = line;
  for (;;) {
    const trimmed = rest.trimStart();
    const close = trimmed.indexOf(']');
    if (close < 0 || !trimmed.startsWith('[')) {
      break;
    }
    const ms = time(trimmed.slice(1, close));
    if (ms === undefined) {
      break;
    }
    labels.push(ms);
    rest = trimmed.slice(close + 1);
  }
  return [labels, rest];
}

/** A header `[key:value]`, if that is what the line is. */
function tag(line: string): [string, string] | undefined {
  const l = line.trim();
  if (!l.startsWith('[') || !l.endsWith(']') || l.length < 2) {
    return undefined;
  }
  const inside = l.slice(1, -1);
  const colon = inside.indexOf(':');
  if (colon < 0) {
    return undefined;
  }
  const key = inside.slice(0, colon).trim();
  // Letters only: that way `[01:23]` does not pass for a tag.
  if (!/^[A-Za-z]+$/.test(key)) {
    return undefined;
  }
  return [key, inside.slice(colon + 1)];
}

/** The next `<mm:ss.xx>`: the text before it, its time, the text after it. */
function nextWordStamp(text: string): [string, number, string] | undefined {
  let from = 0;
  for (;;) {
    const open = text.indexOf('<', from);
    if (open < 0) {
      return undefined;
    }
    const close = text.indexOf('>', open);
    if (close >= 0) {
      const ms = time(text.slice(open + 1, close));
      if (ms !== undefined) {
        return [text.slice(0, open), ms, text.slice(close + 1)];
      }
    }
    from = open + 1;
  }
}

function stripWordStamps(line: string): string {
  let out = '';
  let text = line;
  for (let next = nextWordStamp(text); next; next = nextWordStamp(text)) {
    out += next[0];
    text = next[2];
  }
  out += text;
  return out.split(/\s+/).filter(Boolean).join(' ');
}

const startsWithSpace = (s: string) => /^\s/.test(s);
const endsWithSpace = (s: string) => /\s$/.test(s);

/**
 * The words of a stamped line, timed when the line carries `<mm:ss.xx>`.
 * Null for a line with no words, which ends the voice before it.
 */
function words(rest: string, lineStart: number, shift: number): Line | null {
  const moved = (ms: number) => Math.max(ms + shift, 0);
  const chunks: Array<[number | undefined, string]> = [];
  let text = rest;
  let current: number | undefined;
  for (let next = nextWordStamp(text); next; next = nextWordStamp(text)) {
    chunks.push([current, next[0]]);
    current = next[1];
    text = next[2];
  }
  chunks.push([current, text]);
  if (chunks.every(([stamp]) => stamp === undefined)) {
    const whole = rest.trim();
    return whole === '' ? null : { text: whole };
  }

  const line: Line & { segments: Segment[] } = { text: '', segments: [] };
  chunks.forEach(([stamp, chunk], i) => {
    const word = chunk.trim();
    const last = line.segments.at(-1);
    if (word === '') {
      // A stamp followed by nothing closes the word before it and, at the
      // very end, the line.
      if (last) {
        if (stamp !== undefined) {
          last.end_ms = moved(stamp);
          if (i + 1 === chunks.length) {
            line.end_ms = moved(stamp);
          }
        }
        last.space_after ||= /\s/.test(chunk);
      }
      return;
    }
    if (last) {
      last.space_after ||= startsWithSpace(chunk);
    }
    line.segments.push({
      text: word,
      start_ms: stamp !== undefined ? moved(stamp) : lineStart,
      space_after: endsWithSpace(chunk)
    });
  });
  const last = line.segments.at(-1);
  if (!last) {
    return null;
  }
  last.space_after = false;
  return line;
}

/** Reads LRC lyrics, or plain text when there are no stamps. */
export function parseLrc(text: string): Document {
  const stamped: Array<[number, Line | null]> = [];
  const loose: string[] = [];
  let offset = 0;
  const doc: Document = { schema: SCHEMA, timing: 'unsynced', lines: [] };

  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r+$/, '');
    const [labels, rest] = labelsOf(line);
    if (labels.length === 0) {
      const header = tag(line);
      if (!header) {
        if (line.trim() !== '') {
          loose.push(stripWordStamps(line));
        }
        continue;
      }
      const [key, value] = header;
      const stated = value.trim();
      if (key === 'offset') {
        const n = stated.replace(/^\++/, '');
        offset = /^-?\d+$/.test(n) ? Number(n) : 0;
      } else if (key === 'ti' && stated !== '') {
        doc.title = stated;
      } else if (key === 'ar' && stated !== '') {
        doc.artist = stated;
      } else if (key === 'length') {
        const length = time(stated);
        if (length !== undefined) {
          doc.duration_ms = length;
        }
      }
      continue;
    }
    const first = labels[0] ?? 0;
    for (const at of labels) {
      // Word stamps are absolute. On a repeated line they belong to its
      // first time; the others are the same words moved along.
      stamped.push([at, words(rest, at, at - first)]);
    }
  }

  if (stamped.length === 0) {
    doc.lines = loose.map(t => ({ text: t }));
    return finish(doc);
  }

  // The offset is positive when the lyric has to come earlier.
  const shift = (ms: number) => Math.max(ms - offset, 0);
  stamped.sort((a, b) => a[0] - b[0]);
  const lines: Line[] = [];
  for (const [stamp, line] of stamped) {
    const at = shift(stamp);
    if (line) {
      line.start_ms = at;
      if (line.end_ms !== undefined) {
        line.end_ms = shift(line.end_ms);
      }
      for (const segment of line.segments ?? []) {
        segment.start_ms = shift(segment.start_ms);
        if (segment.end_ms !== undefined) {
          segment.end_ms = shift(segment.end_ms);
        }
      }
      lines.push(line);
    } else {
      const previous = lines.at(-1);
      if (previous && previous.end_ms === undefined) {
        previous.end_ms = at;
      }
    }
  }
  doc.lines = lines;
  return finish(doc);
}

/**
 * Text a provider says is plain. Read as LRC with no stamps, so header tags
 * and stray word stamps stay off the screen; stamps that do parse are not
 * believed, because the provider said it was plain.
 */
export function plainLyrics(text: string): Document {
  const doc = parseLrc(text);
  return doc.timing === 'unsynced' ? doc : plain(text);
}
