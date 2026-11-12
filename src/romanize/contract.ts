import { BadRequest, readBody } from '../api/contract.ts';
import { readTranslateRequest } from '../translate/contract.ts';
import type { Track } from '../matching/judge.ts';

export const ROMANIZE_PATH = '/v1/lyrics/romanize';
export const SCHEME = 'standard';

export interface RomanizeRequest {
  lines: string[];
  from?: string;
  track?: Track;
  scheme: typeof SCHEME;
}

/** The standard is selected per language, including mixed-language lyrics. */
export function readRomanizeRequest(value: unknown): RomanizeRequest {
  const body = readBody(value);
  if (body.scheme !== undefined && body.scheme !== SCHEME) {
    throw new BadRequest('scheme must be standard');
  }
  const { lines, from, track } = readTranslateRequest({ ...body, language: 'und' });
  return { lines, scheme: SCHEME, ...(from ? { from } : {}), ...(track ? { track } : {}) };
}

/** A line is requested only if it contains letters outside the Latin script. */
const LETTER = /\p{L}/u;
const LATIN = /\p{Script=Latin}/u;

export function needsRomanization(text: string): boolean {
  for (const character of text) {
    if (LETTER.test(character) && !LATIN.test(character)) return true;
  }
  return false;
}

export function languageOf(from?: string): string {
  const primary = from?.toLowerCase().split('-')[0] ?? 'und';
  if (primary === 'ja') return 'ja-Latn-hepburn';
  if (primary === 'zh' || primary === 'cmn') return `${primary}-Latn-pinyin`;
  return `${primary}-Latn`;
}
