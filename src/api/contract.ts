/**
 * The HTTP contract between Chilpa and its lyrics service.
 *
 *   POST /v1/lyrics/resolve
 *   { "schema": 1,
 *     "track": { "title", "artist", "album"?, "duration_ms"?, "isrc"?, "mbid"? },
 *     "preferences": { "minimum_sync": "unsynced" | "line" | "word" | "syllable", "language": null | "es", "providers"?: string[] } }
 *
 *   200 { "schema": 1, "status": "found", "document": { ... } }
 *   200 { "schema": 1, "status": "none" }
 *
 * A failure is an HTTP failure, never "none": 503 with `Retry-After` when
 * the providers could not be asked, 400 for a request that cannot be read.
 * Whoever implements this contract, a Worker today or a daemon tomorrow,
 * Chilpa sees the same thing.
 */

import { isTiming } from '../model/document.ts';
import type { Document } from '../model/document.ts';
import type { Track } from '../matching/judge.ts';
import type { Preferences } from '../resolver/resolver.ts';

export const SCHEMA = 1;
export const RESOLVE_PATH = '/v1/lyrics/resolve';
export const REJECT_PATH = '/v1/lyrics/reject';
/** The largest request read. A track's names are a few hundred bytes. */
export const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_TEXT = 512;

export interface ResolveRequest {
  track: Track;
  preferences: Preferences;
}

export type ResolveResponse =
  | { schema: 1; status: 'found'; document: Document }
  | { schema: 1; status: 'none' };

/** Why a request cannot be read. */
export class BadRequest extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function text(fields: Record<string, unknown>, key: string, required: boolean): string | undefined {
  const value = fields[key];
  if (value === undefined || value === null) {
    if (required) {
      throw new BadRequest(`track.${key} is required`);
    }
    return undefined;
  }
  if (typeof value !== 'string' || value.length > MAX_TEXT) {
    throw new BadRequest(`track.${key} must be a string of at most ${MAX_TEXT} characters`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    if (required) {
      throw new BadRequest(`track.${key} is required`);
    }
    return undefined;
  }
  return trimmed;
}

/** The body as an object of the current schema, or why it is not. */
export function readBody(body: unknown): Record<string, unknown> {
  if (!isObject(body)) {
    throw new BadRequest('the body must be a JSON object');
  }
  if (body.schema !== SCHEMA) {
    throw new BadRequest(`schema must be ${SCHEMA}`);
  }
  return body;
}

/** Reads a track from a request, or says why it cannot be read. */
export function readTrack(value: unknown): Track {
  if (!isObject(value)) {
    throw new BadRequest('track is required');
  }
  const fields = value;
  const track: Track = { title: text(fields, 'title', true)!, artist: text(fields, 'artist', true)! };
  const album = text(fields, 'album', false);
  if (album !== undefined) {
    track.album = album;
  }
  const duration = fields.duration_ms;
  if (duration !== undefined && duration !== null) {
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || duration > 24 * 3_600_000) {
      throw new BadRequest('track.duration_ms must be a positive number of milliseconds');
    }
    track.duration_ms = Math.round(duration);
  }
  // An identifier that is not one is left out: a wrong ISRC would be
  // believed over the names.
  const isrc = text(fields, 'isrc', false)?.replaceAll('-', '').toUpperCase();
  if (isrc !== undefined && /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) {
    track.isrc = isrc;
  }
  const mbid = text(fields, 'mbid', false)?.toLowerCase();
  if (mbid !== undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(mbid)) {
    track.mbid = mbid;
  }
  return track;
}

/** Reads a request body, or says why it cannot be read. */
export function readRequest(value: unknown): ResolveRequest {
  const body = readBody(value);
  const track = readTrack(body.track);

  const preferences: Preferences = { minimumSync: 'unsynced' };
  if (body.preferences !== undefined && body.preferences !== null) {
    if (!isObject(body.preferences)) {
      throw new BadRequest('preferences must be an object');
    }
    const minimum = body.preferences.minimum_sync;
    if (minimum !== undefined && minimum !== null) {
      if (!isTiming(minimum)) {
        throw new BadRequest('preferences.minimum_sync must be unsynced, line, word or syllable');
      }
      preferences.minimumSync = minimum;
    }
    const language = body.preferences.language;
    if (typeof language === 'string' && language.trim() !== '' && language.length <= 35) {
      preferences.language = language.trim();
    }
    const providers = body.preferences.providers;
    if (providers !== undefined && providers !== null) {
      if (!Array.isArray(providers) || providers.length > 16 || providers.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id))) {
        throw new BadRequest('preferences.providers must be a list of provider ids');
      }
      preferences.providers = [...new Set(providers)];
    }
  }
  return { track, preferences };
}

export function readRejection(value: unknown): { track: Track; provider: string; fingerprint: string } {
  const body = readBody(value);
  const provider = body.provider;
  const fingerprint = body.fingerprint;
  if (typeof provider !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(provider)) throw new BadRequest('provider must be a provider id');
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new BadRequest('fingerprint must be a result id');
  return { track: readTrack(body.track), provider, fingerprint };
}
