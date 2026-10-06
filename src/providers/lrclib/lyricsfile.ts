/**
 * Lyricsfile, LRCLIB's own format, turned into the lyrics document.
 *
 * A Lyricsfile is YAML: lines with a start, an optional end and optional
 * timed words whose text carries its own spaces. The document keeps a word
 * without its spaces and says whether one follows, so that is the one change
 * made here.
 *
 * Only version "1.0" is read. A file of another version is not guessed at:
 * the record's LRC is used instead.
 */

import { parse } from 'yaml';
import { SCHEMA, finish, millis } from '../../model/document.ts';
import type { Document, Line, Segment } from '../../model/document.ts';

/** The largest Lyricsfile read. */
const MAX_LENGTH = 512 * 1024;

type Yaml = Record<string, unknown>;

const isObject = (value: unknown): value is Yaml => typeof value === 'object' && value !== null && !Array.isArray(value);
const whole = (value: unknown): number | undefined => (Number.isInteger(value) ? millis(value) : undefined);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The words of a line as segments. */
function segments(words: unknown[]): Segment[] {
  const out: Segment[] = [];
  for (const word of words) {
    if (!isObject(word)) {
      continue;
    }
    const start = whole(word.start_ms);
    if (start === undefined) {
      continue;
    }
    const raw = text(word.text);
    const previous = out.at(-1);
    if (raw.trim() === '') {
      if (previous) {
        previous.space_after = true;
      }
      continue;
    }
    if (previous && /^\s/.test(raw)) {
      previous.space_after = true;
    }
    const segment: Segment = { text: raw.trim(), start_ms: start, space_after: /\s$/.test(raw) };
    const end = whole(word.end_ms);
    if (end !== undefined) {
      segment.end_ms = Math.max(end, start);
    }
    out.push(segment);
  }
  const last = out.at(-1);
  if (last) {
    last.space_after = false;
  }
  return out;
}

/**
 * The document for a Lyricsfile, or undefined when it cannot be read, has
 * another version, is an instrumental or has no timed lines.
 */
export function lyricsfile(source: string): Document | undefined {
  if (source.length > MAX_LENGTH) {
    return undefined;
  }
  let doc: unknown;
  try {
    doc = parse(source);
  } catch {
    return undefined;
  }
  if (!isObject(doc) || doc.version !== '1.0' || !Array.isArray(doc.lines)) {
    return undefined;
  }
  const metadata = isObject(doc.metadata) ? doc.metadata : {};
  if (metadata.instrumental === true) {
    return undefined;
  }
  const lines: Line[] = [];
  for (const entry of doc.lines) {
    if (!isObject(entry)) {
      continue;
    }
    const start = whole(entry.start_ms);
    if (start === undefined) {
      continue;
    }
    const words = Array.isArray(entry.words) ? entry.words : [];
    const stated = text(entry.text);
    if (stated.trim() === '' && words.length === 0) {
      // An empty line is a silence. Its start ends the line before it when
      // that one states no end.
      const previous = lines.at(-1);
      if (previous && previous.end_ms === undefined) {
        previous.end_ms = start;
      }
      continue;
    }
    const line: Line = { start_ms: start, text: stated.trim() };
    const end = whole(entry.end_ms);
    if (end !== undefined) {
      line.end_ms = Math.max(end, start);
    }
    const timed = segments(words);
    if (timed.length > 0) {
      line.segments = timed;
    }
    lines.push(line);
  }
  if (lines.length === 0) {
    return undefined;
  }
  const document: Document = { schema: SCHEMA, timing: 'line', lines };
  const language = text(metadata.language).trim();
  if (language !== '') {
    document.language = language;
  }
  const duration = whole(metadata.duration_ms);
  if (duration !== undefined) {
    document.duration_ms = duration;
  }
  return finish(document);
}
