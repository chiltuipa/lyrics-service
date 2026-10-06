/**
 * The cache in SQL. The statements are plain SQLite, so the same class
 * serves Cloudflare D1 in the Worker and a SQLite file in the standalone
 * daemon; each hands in a driver with two methods.
 */

import { BUCKET_TOLERANCE, PARSER_VERSION } from './cache.ts';
import type { Found, Identity, LyricsCache, Row } from './cache.ts';

export type Value = string | number | null;

export interface Sql {
  all(query: string, params: Value[]): Promise<Array<Record<string, unknown>>>;
  run(query: string, params: Value[]): Promise<void>;
}

export const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS lyrics (
  key TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  provider TEXT NOT NULL,
  found INTEGER NOT NULL,
  document TEXT,
  claim TEXT,
  raw TEXT,
  parser INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (key, bucket, provider)
)`;

export class SqlCache implements LyricsCache {
  readonly parserVersion = PARSER_VERSION;
  private readonly sql: Sql;
  private readonly now: () => number;
  private ready: Promise<void> | undefined;

  constructor(sql: Sql, options: { now?: () => number } = {}) {
    this.sql = sql;
    this.now = options.now ?? (() => Date.now());
  }

  /** Creates the table the first time, once per instance. */
  private ensure(): Promise<void> {
    this.ready ??= this.sql.run(SCHEMA_SQL, []).catch(error => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  async get(identity: Identity): Promise<Row[]> {
    await this.ensure();
    const rows = await this.sql.all(
      `SELECT bucket, provider, found, document, claim, raw, parser, fetched_at FROM lyrics
       WHERE key = ?1 AND abs(bucket - ?2) <= ${BUCKET_TOLERANCE} ORDER BY abs(bucket - ?2)`,
      [identity.key, identity.bucket]
    );
    const out: Row[] = [];
    for (const r of rows) {
      const row: Row = { provider: String(r.provider), bucket: Number(r.bucket), parser: Number(r.parser), fetchedAt: Number(r.fetched_at) };
      if (Number(r.found) !== 0) {
        try {
          const found: Found = { claim: JSON.parse(String(r.claim)), document: JSON.parse(String(r.document)) };
          if (typeof r.raw === 'string') {
            found.raw = r.raw;
          }
          row.found = found;
        } catch {
          // A row that cannot be read is not a row.
          continue;
        }
      }
      out.push(row);
    }
    return out;
  }

  async putFound(identity: Identity, provider: string, found: Found): Promise<void> {
    await this.write(identity, provider, found);
  }

  async putNone(provider: string, identity: Identity): Promise<void> {
    await this.write(identity, provider, undefined);
  }

  async invalidate(identity: Identity, provider?: string): Promise<void> {
    await this.ensure();
    if (provider === undefined) {
      await this.sql.run('DELETE FROM lyrics WHERE key = ?1 AND bucket = ?2', [identity.key, identity.bucket]);
    } else {
      await this.sql.run('DELETE FROM lyrics WHERE key = ?1 AND bucket = ?2 AND provider = ?3', [identity.key, identity.bucket, provider]);
    }
  }

  private async write(identity: Identity, provider: string, found: Found | undefined): Promise<void> {
    await this.ensure();
    await this.sql.run(
      `INSERT OR REPLACE INTO lyrics (key, bucket, provider, found, document, claim, raw, parser, fetched_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      [
        identity.key,
        identity.bucket,
        provider,
        found ? 1 : 0,
        found ? JSON.stringify(found.document) : null,
        found ? JSON.stringify(found.claim) : null,
        found?.raw ?? null,
        this.parserVersion,
        Math.floor(this.now() / 1_000)
      ]
    );
  }
}

/** Cloudflare D1 as a driver. */
export function d1(database: D1Database): Sql {
  return {
    async all(query, params) {
      const result = await database.prepare(query).bind(...params).all<Record<string, unknown>>();
      return result.results;
    },
    async run(query, params) {
      await database.prepare(query).bind(...params).run();
    }
  };
}
