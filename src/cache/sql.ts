/**
 * The cache in SQL. The statements are plain SQLite, so the same class
 * serves Cloudflare D1 in the Worker and a SQLite file in the standalone
 * daemon; each hands in a driver with two methods.
 */

import { BUCKET_TOLERANCE, NONE_FOR_S, PARSER_VERSION } from './cache.ts';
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
  used_at INTEGER,
  PRIMARY KEY (key, bucket, provider)
)`;

/** The most lyrics dropped in one statement, and the most such statements in one prune. */
const PRUNE_BATCH = 500;
const PRUNE_BATCHES = 15;
/** The most expired "none" rows dropped in one prune. */
const PRUNE_NONES = 10_000;
/** A prune ends this far below the limit, so the next one has nothing to do for a while. */
const PRUNE_TO = 0.9;

export interface Pruned {
  /** The database's bytes when it began and when it ended. */
  before: number;
  after: number;
}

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
    this.ready ??= this.prepare().catch(error => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  private async prepare(): Promise<void> {
    await this.sql.run(SCHEMA_SQL, []);
    // Tables made before `used_at` gain it here.
    const dated = await this.sql.all("SELECT name FROM pragma_table_info('lyrics') WHERE name = 'used_at'", []);
    if (dated.length > 0) {
      return;
    }
    try {
      await this.sql.run('ALTER TABLE lyrics ADD COLUMN used_at INTEGER', []);
    } catch (error) {
      // Another instance added it in between.
      if (!/duplicate column/i.test(String(error))) {
        throw error;
      }
    }
  }

  async get(identity: Identity): Promise<Row[]> {
    await this.ensure();
    const rows = await this.sql.all(
      `SELECT bucket, provider, found, document, claim, raw, parser, fetched_at, COALESCE(used_at, fetched_at) AS used_at FROM lyrics
       WHERE key = ?1 AND abs(bucket - ?2) <= ${BUCKET_TOLERANCE} ORDER BY abs(bucket - ?2)`,
      [identity.key, identity.bucket]
    );
    const out: Row[] = [];
    for (const r of rows) {
      const row: Row = { provider: String(r.provider), bucket: Number(r.bucket), parser: Number(r.parser), fetchedAt: Number(r.fetched_at), usedAt: Number(r.used_at) };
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

  async touch(identity: Identity): Promise<void> {
    await this.ensure();
    await this.sql.run(
      `UPDATE lyrics SET used_at = ?3 WHERE key = ?1 AND abs(bucket - ?2) <= ${BUCKET_TOLERANCE} AND found = 1`,
      [identity.key, identity.bucket, this.seconds()]
    );
  }

  /**
   * Makes room. Every "none" too old to be believed goes, and when the
   * database is past `maxBytes`, the lyrics asked for longest ago go until it
   * is some way below. `size` says the bytes in use now. The work of one call
   * is bounded; what is left over is the next one's.
   */
  async prune(size: () => Promise<number>, options: { maxBytes: number; batch?: number; batches?: number }): Promise<Pruned> {
    await this.ensure();
    const before = await size();
    await this.sql.run(
      'DELETE FROM lyrics WHERE rowid IN (SELECT rowid FROM lyrics WHERE found = 0 AND fetched_at <= ?1 LIMIT ?2)',
      [this.seconds() - NONE_FOR_S, PRUNE_NONES]
    );
    let after = await size();
    if (after <= options.maxBytes) {
      return { before, after };
    }
    for (let i = 0; i < (options.batches ?? PRUNE_BATCHES) && after > options.maxBytes * PRUNE_TO; i++) {
      await this.sql.run(
        `DELETE FROM lyrics WHERE rowid IN
         (SELECT rowid FROM lyrics WHERE found = 1 ORDER BY COALESCE(used_at, fetched_at), rowid LIMIT ?1)`,
        [options.batch ?? PRUNE_BATCH]
      );
      const now = await size();
      if (now >= after) {
        // Lyrics are not what fills it: dropping more would only lose them.
        break;
      }
      after = now;
    }
    return { before, after };
  }

  private seconds(): number {
    return Math.floor(this.now() / 1_000);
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
      `INSERT OR REPLACE INTO lyrics (key, bucket, provider, found, document, claim, raw, parser, fetched_at, used_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
      [
        identity.key,
        identity.bucket,
        provider,
        found ? 1 : 0,
        found ? JSON.stringify(found.document) : null,
        found ? JSON.stringify(found.claim) : null,
        found?.raw ?? null,
        this.parserVersion,
        this.seconds()
      ]
    );
  }
}

/** The bytes a D1 database holds, which every answer of it says. */
export async function d1Size(database: D1Database): Promise<number> {
  const bytes = (await database.prepare('SELECT 1').all()).meta.size_after;
  if (!Number.isFinite(bytes)) {
    throw new Error('D1 did not say its size');
  }
  return bytes;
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
