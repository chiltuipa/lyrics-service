/** Rejections belong to one recording and one provider's text, never its catalog. */
import { BUCKET_TOLERANCE } from './cache.ts';
import type { Identity } from './cache.ts';
import type { Sql } from './sql.ts';
import type { Document } from '../model/document.ts';

export interface Rejection { provider: string; fingerprint: string }
export interface Rejections {
  get(identity: Identity): Promise<Rejection[]>;
  put(identity: Identity, rejection: Rejection): Promise<void>;
}

/** Text only: translation, timing and provider metadata cannot disguise the same words. */
export async function fingerprint(document: Document): Promise<string> {
  const text = document.lines.map(line => line.text.trim()).join('\n');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export class MemoryRejections implements Rejections {
  private rows: Array<Rejection & Identity> = [];
  async get(identity: Identity): Promise<Rejection[]> {
    return this.rows.filter(row => row.key === identity.key && Math.abs(row.bucket - identity.bucket) <= BUCKET_TOLERANCE)
      .map(({ provider, fingerprint }) => ({ provider, fingerprint }));
  }
  async put(identity: Identity, rejection: Rejection): Promise<void> {
    const known = this.rows.filter(row => row.key === identity.key && Math.abs(row.bucket - identity.bucket) <= BUCKET_TOLERANCE);
    if (known.some(row => row.provider === rejection.provider && row.fingerprint === rejection.fingerprint)) return;
    if (this.rows.length >= 10_000 || known.length >= 256) throw new Error('The rejection store is full');
    this.rows.push({ ...identity, ...rejection });
  }
}

export class SqlRejections implements Rejections {
  private readonly sql: Sql;
  private ready: Promise<void> | undefined;
  constructor(sql: Sql) { this.sql = sql; }
  private ensure(): Promise<void> {
    this.ready ??= this.sql.run(`CREATE TABLE IF NOT EXISTS rejected_lyrics (
      key TEXT NOT NULL, bucket INTEGER NOT NULL, provider TEXT NOT NULL,
      fingerprint TEXT NOT NULL, rejected_at INTEGER NOT NULL,
      PRIMARY KEY (key, bucket, provider, fingerprint))`, []).catch(error => {
      this.ready = undefined; throw error;
    });
    return this.ready;
  }
  async get(identity: Identity): Promise<Rejection[]> {
    await this.ensure();
    const rows = await this.sql.all(`SELECT provider, fingerprint FROM rejected_lyrics
      WHERE key = ?1 AND abs(bucket - ?2) <= ${BUCKET_TOLERANCE} ORDER BY rejected_at DESC`, [identity.key, identity.bucket]);
    return rows.map(row => ({ provider: String(row.provider), fingerprint: String(row.fingerprint) }));
  }
  async put(identity: Identity, rejection: Rejection): Promise<void> {
    await this.ensure();
    const known = await this.get(identity);
    if (known.some(row => row.provider === rejection.provider && row.fingerprint === rejection.fingerprint)) return;
    // I check limits and insert in the same SQLite statement, including
    // concurrent reports from different clients or worker instances.
    await this.sql.run(`INSERT OR IGNORE INTO rejected_lyrics
      (key, bucket, provider, fingerprint, rejected_at) SELECT ?1, ?2, ?3, ?4, ?5
      WHERE (SELECT count(*) FROM rejected_lyrics) < 100000
        AND (SELECT count(*) FROM rejected_lyrics WHERE key = ?1 AND abs(bucket - ?2) <= ${BUCKET_TOLERANCE}) < 256
        AND NOT EXISTS (SELECT 1 FROM rejected_lyrics WHERE key = ?1 AND abs(bucket - ?2) <= ${BUCKET_TOLERANCE}
          AND provider = ?3 AND fingerprint = ?4)`,
      [identity.key, identity.bucket, rejection.provider, rejection.fingerprint, Date.now()]);
    const saved = await this.get(identity);
    if (!saved.some(row => row.provider === rejection.provider && row.fingerprint === rejection.fingerprint)) throw new Error('The rejection store is full');
  }
}
