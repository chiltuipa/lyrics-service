/**
 * Musixmatch's richsync, turned into the lyrics document.
 *
 * A richsync body is a JSON list of lines. Each has a start `ts` and an end
 * `te` in seconds, the text `x`, and a list `l` of pieces: `c` is a word or
 * the space between two words, `o` its offset in seconds from the line's
 * start. A piece lasts until the next one begins; the last, until the line
 * ends.
 */

import { SCHEMA, finish, millis } from '../../model/document.ts';
import type { Document, Line, Segment } from '../../model/document.ts';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const seconds = (value: unknown): number | undefined => (typeof value === 'number' ? millis(value * 1_000) : undefined);

/** The document for a richsync body, or undefined when it cannot be read. */
export function richsync(body: string): Document | undefined {
  let list: unknown;
  try {
    list = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!Array.isArray(list)) {
    return undefined;
  }
  const lines: Line[] = [];
  for (const entry of list) {
    if (!isObject(entry)) {
      continue;
    }
    const start = seconds(entry.ts);
    if (start === undefined) {
      continue;
    }
    const end = seconds(entry.te);
    const pieces = (Array.isArray(entry.l) ? entry.l : []).filter(isObject);
    const segments: Segment[] = [];
    const origin = typeof entry.ts === 'number' ? entry.ts : 0;
    for (const piece of pieces) {
      const text = typeof piece.c === 'string' ? piece.c : '';
      const at = typeof piece.o === 'number' ? millis((origin + piece.o) * 1_000) : undefined;
      const previous = segments.at(-1);
      if (text.trim() === '') {
        // The space between two words: it ends the word before it.
        if (previous) {
          previous.space_after = true;
          if (at !== undefined && previous.end_ms === undefined) {
            previous.end_ms = Math.max(at, previous.start_ms);
          }
        }
        continue;
      }
      if (at === undefined) {
        continue;
      }
      if (previous) {
        previous.space_after ||= /^\s/.test(text);
        if (previous.end_ms === undefined) {
          previous.end_ms = Math.max(at, previous.start_ms);
        }
      }
      segments.push({ text: text.trim(), start_ms: at, space_after: /\s$/.test(text) });
    }
    const last = segments.at(-1);
    if (last) {
      last.space_after = false;
      if (last.end_ms === undefined && end !== undefined) {
        last.end_ms = Math.max(end, last.start_ms);
      }
    }
    const text = typeof entry.x === 'string' ? entry.x.trim() : '';
    if (segments.length === 0 && text === '') {
      // A line with nothing sung is a silence: it ends the line before it.
      const previous = lines.at(-1);
      if (previous && previous.end_ms === undefined) {
        previous.end_ms = start;
      }
      continue;
    }
    const line: Line = { start_ms: start, text };
    if (end !== undefined) {
      line.end_ms = Math.max(end, start);
    }
    if (segments.length > 0) {
      line.segments = segments;
    }
    lines.push(line);
  }
  if (lines.length === 0) {
    return undefined;
  }
  return finish({ schema: SCHEMA, timing: 'line', lines });
}
