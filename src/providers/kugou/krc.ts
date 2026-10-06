/**
 * KRC, Kugou's lyrics format, turned into the lyrics document.
 *
 * On the wire a KRC is base64 of the four bytes `krc1` followed by the
 * text, deflated and then XORed with a sixteen-byte key that every reader
 * of the format carries. The text is LRC-like headers and one line per sung
 * line:
 *
 *   [28200,4250]<0,200,0>When <200,370,0>you <570,240,0>can't
 *
 * The line starts at 28200 ms and lasts 4250; each word starts that many
 * milliseconds into its line and lasts that long. A word's text carries the
 * space that follows it.
 *
 * A `[language:…]` header holds, in base64, JSON with translations and
 * romanizations: one entry per sung line, in the same order.
 */

import { SCHEMA, finish } from '../../model/document.ts';
import type { Document, Layer, Line, Segment } from '../../model/document.ts';

const MAGIC = 'krc1';
const KEY = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69];
/** The largest KRC read, packed and unpacked. */
const MAX_PACKED = 512 * 1024;
const MAX_TEXT = 2 * 1024 * 1024;

function bytesOf(base64: string): Uint8Array | undefined {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return undefined;
  }
}

/** Text from base64 of UTF-8, or undefined when it is not that. */
export function textOf(base64: string): string | undefined {
  const bytes = bytesOf(base64);
  return bytes ? new TextDecoder().decode(bytes) : undefined;
}

/** The text of a KRC as it comes on the wire, or undefined when it is not one. */
export async function unpack(base64: string): Promise<string | undefined> {
  if (base64.length > MAX_PACKED) {
    return undefined;
  }
  const bytes = bytesOf(base64);
  if (!bytes || bytes.length <= MAGIC.length || new TextDecoder().decode(bytes.subarray(0, MAGIC.length)) !== MAGIC) {
    return undefined;
  }
  const packed = bytes.slice(MAGIC.length);
  for (let i = 0; i < packed.length; i += 1) {
    packed[i] = (packed[i] ?? 0) ^ (KEY[i % KEY.length] ?? 0);
  }
  try {
    const inflated = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate'));
    const reader = inflated.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > MAX_TEXT) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
    const whole = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      whole.set(chunk, at);
      at += chunk.byteLength;
    }
    // Some files start with a byte-order mark.
    return new TextDecoder().decode(whole).replace(/^﻿/, '');
  } catch {
    return undefined;
  }
}

const LINE = /^\[(\d+),(\d+)\](.*)$/;
const WORD = /<(\d+),(\d+),\d+>([^<]*)/g;
const HEADER = /^\[([a-z]+):(.*)\]$/i;

/** The words of a line as segments, from its `<offset,length,0>text` pieces. */
function segments(rest: string, lineStart: number): Segment[] {
  const out: Segment[] = [];
  for (const [, offset, length, raw = ''] of rest.matchAll(WORD)) {
    const previous = out.at(-1);
    const text = raw.trim();
    if (text === '') {
      // A piece of only space is the gap after the word before it.
      if (previous && raw !== '') {
        previous.space_after = true;
      }
      continue;
    }
    if (previous && /^\s/.test(raw)) {
      previous.space_after = true;
    }
    const start = lineStart + Number(offset);
    out.push({ text, start_ms: start, end_ms: start + Number(length), space_after: /\s$/.test(raw) });
  }
  const last = out.at(-1);
  if (last) {
    last.space_after = false;
  }
  return out;
}

/** The translations and romanizations a `[language:…]` header carries. */
function layersOf(header: string, positions: number[]): Layer[] {
  let blob: unknown;
  try {
    blob = JSON.parse(textOf(header) ?? '');
  } catch {
    return [];
  }
  const content = typeof blob === 'object' && blob !== null ? (blob as { content?: unknown }).content : undefined;
  const layers: Layer[] = [];
  for (const entry of Array.isArray(content) ? content : []) {
    const lines: unknown = typeof entry === 'object' && entry !== null ? (entry as { lyricContent?: unknown }).lyricContent : undefined;
    const type: unknown = typeof entry === 'object' && entry !== null ? (entry as { type?: unknown }).type : undefined;
    if (!Array.isArray(lines) || (type !== 0 && type !== 1)) {
      continue;
    }
    const layer: Layer = type === 1
      // Kugou translates into Chinese.
      ? { kind: 'translation', language: 'zh', lines: [] }
      : { kind: 'romanization', language: 'und-Latn', lines: [] };
    positions.forEach((original, position) => {
      const pieces: unknown = lines[original];
      const text = (Array.isArray(pieces) ? pieces : []).filter((p): p is string => typeof p === 'string').join('').trim();
      if (text !== '') {
        layer.lines.push({ line: position, text });
      }
    });
    if (layer.lines.length > 0) {
      layers.push(layer);
    }
  }
  return layers;
}

/** The document for the text of a KRC, or undefined when it has no lines. */
export function krc(text: string): Document | undefined {
  const document: Document = { schema: SCHEMA, timing: 'line', lines: [] };
  /** Each sung line with its place among the sung lines of the file. */
  const sung: Array<{ line: Line; original: number }> = [];
  let language: string | undefined;
  let count = 0;
  for (const raw of text.split('\n')) {
    const row = raw.replace(/\r+$/, '');
    const timed = LINE.exec(row);
    if (!timed) {
      const header = HEADER.exec(row.trim());
      const value = header?.[2]?.trim() ?? '';
      if (header && value !== '') {
        const key = header[1]?.toLowerCase();
        if (key === 'ti') document.title = value;
        else if (key === 'ar') document.artist = value;
        else if (key === 'language') language = value;
        else if (key === 'total' && /^\d+$/.test(value) && Number(value) > 0) document.duration_ms = Number(value);
      }
      continue;
    }
    const original = count;
    count += 1;
    const start = Number(timed[1]);
    const rest = timed[3] ?? '';
    const words = segments(rest, start);
    const plain = rest.replace(/<\d+,\d+,\d+>/g, '').trim();
    if (words.length === 0 && plain === '') {
      continue;
    }
    const line: Line = { start_ms: start, end_ms: start + Number(timed[2]), text: plain };
    if (words.length > 0) {
      line.segments = words;
    }
    sung.push({ line, original });
  }
  if (sung.length === 0) {
    return undefined;
  }
  // Put in order here, the same way `finish` does, so a layer's positions
  // are the document's.
  sung.sort((a, b) => (a.line.start_ms ?? 0) - (b.line.start_ms ?? 0));
  document.lines = sung.map(s => s.line);
  const finished = finish(document);
  const layers = language === undefined ? [] : layersOf(language, sung.map(s => s.original));
  return layers.length > 0 ? { ...finished, layers } : finished;
}
