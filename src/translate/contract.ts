/**
 * The HTTP contract for translating lyrics Chilpa already has.
 *
 *   POST /v1/lyrics/translate
 *   { "schema": 1,
 *     "language": "es",                      // the language wanted
 *     "from": "en",                          // the language sung, when known
 *     "track": { "title", "artist", ... },   // optional, as in resolve
 *     "lines": ["First line", "Second line"] }
 *
 *   200 { "schema": 1, "status": "found", "layer": { "kind": "translation", "language": "es", "provider": "...", "lines": [{ "line": 0, "text": "..." }] } }
 *   200 { "schema": 1, "status": "none" }
 *
 * The lines are the document's, in order; the layer answers by position.
 * A line whose translation would say the same as the original is left
 * out of the layer. A failure is an HTTP failure: 503 with `Retry-After`
 * when the translator could not be asked.
 */

import { BadRequest, readBody, readTrack } from '../api/contract.ts';
import type { Track } from '../matching/judge.ts';

export const TRANSLATE_PATH = '/v1/lyrics/translate';
/** The most lines translated at once: a long song has a few dozen. */
export const MAX_LINES = 200;
/** The longest line translated. */
export const MAX_LINE_CHARS = 500;
/** The largest request read: the lines of one song. */
export const MAX_TRANSLATE_REQUEST_BYTES = 128 * 1024;

export interface TranslateRequest {
  language: string;
  from?: string;
  track?: Track;
  lines: string[];
}

/** A language tag as BCP 47 writes it: letters, digits and dashes. */
const LANGUAGE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

function language(value: unknown, key: string, required: boolean): string | undefined {
  if (value === undefined || value === null) {
    if (required) {
      throw new BadRequest(`${key} is required`);
    }
    return undefined;
  }
  if (typeof value !== 'string' || !LANGUAGE.test(value.trim())) {
    throw new BadRequest(`${key} must be a language tag such as "es" or "pt-BR"`);
  }
  return value.trim();
}

/** Reads a translate request body, or says why it cannot be read. */
export function readTranslateRequest(value: unknown): TranslateRequest {
  const body = readBody(value);
  const lines = body.lines;
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_LINES) {
    throw new BadRequest(`lines must be a list of 1 to ${MAX_LINES} lines`);
  }
  if (lines.some(line => typeof line !== 'string' || Array.from(line).length > MAX_LINE_CHARS)) {
    throw new BadRequest(`lines must be strings of at most ${MAX_LINE_CHARS} characters`);
  }
  const request: TranslateRequest = { language: language(body.language, 'language', true)!, lines: lines as string[] };
  const from = language(body.from, 'from', false);
  if (from !== undefined) {
    request.from = from;
  }
  if (body.track !== undefined && body.track !== null) {
    request.track = readTrack(body.track);
  }
  return request;
}
