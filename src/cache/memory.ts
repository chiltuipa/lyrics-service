/** A cache that lives in memory: for tests and for a run without storage. */

import { BUCKET_TOLERANCE, PARSER_VERSION } from './cache.ts';
import type { Found, Identity, LyricsCache, Row } from './cache.ts';

/** The most songs kept. Past it, the ones written or dated longest ago are dropped. */
const MAX_SONGS = 5_000;

export class MemoryCache implements LyricsCache {
  readonly parserVersion: number;
  private readonly songs = new Map<string, Row[]>();
  private readonly now: () => number;

  constructor(options: { now?: () => number; parserVersion?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.parserVersion = options.parserVersion ?? PARSER_VERSION;
  }

  async get(identity: Identity): Promise<Row[]> {
    const rows = this.songs.get(identity.key) ?? [];
    return rows
      .filter(row => Math.abs(row.bucket - identity.bucket) <= BUCKET_TOLERANCE)
      .sort((a, b) => Math.abs(a.bucket - identity.bucket) - Math.abs(b.bucket - identity.bucket))
      .map(row => structuredClone(row));
  }

  async putFound(identity: Identity, provider: string, found: Found): Promise<void> {
    this.write(identity, { provider, bucket: identity.bucket, found: structuredClone(found), parser: this.parserVersion, fetchedAt: this.seconds(), usedAt: this.seconds() });
  }

  async putNone(provider: string, identity: Identity): Promise<void> {
    this.write(identity, { provider, bucket: identity.bucket, parser: this.parserVersion, fetchedAt: this.seconds(), usedAt: this.seconds() });
  }

  async touch(identity: Identity): Promise<void> {
    const rows = this.songs.get(identity.key);
    if (!rows) {
      return;
    }
    for (const row of rows) {
      if (row.found && Math.abs(row.bucket - identity.bucket) <= BUCKET_TOLERANCE) {
        row.usedAt = this.seconds();
      }
    }
    this.songs.delete(identity.key);
    this.songs.set(identity.key, rows);
  }

  async invalidate(identity: Identity, provider?: string): Promise<void> {
    const rows = (this.songs.get(identity.key) ?? []).filter(row => row.bucket !== identity.bucket || (provider !== undefined && row.provider !== provider));
    if (rows.length > 0) {
      this.songs.set(identity.key, rows);
    } else {
      this.songs.delete(identity.key);
    }
  }

  private seconds(): number {
    return Math.floor(this.now() / 1_000);
  }

  private write(identity: Identity, row: Row): void {
    const rows = (this.songs.get(identity.key) ?? []).filter(r => r.bucket !== row.bucket || r.provider !== row.provider);
    rows.push(row);
    this.songs.delete(identity.key);
    this.songs.set(identity.key, rows);
    if (this.songs.size > MAX_SONGS) {
      const oldest = this.songs.keys().next().value;
      if (oldest !== undefined) {
        this.songs.delete(oldest);
      }
    }
  }
}
