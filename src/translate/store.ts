/**
 * Translations already made, behind an interface the service can use
 * without knowing where the rows live: memory, D1 or a SQLite file.
 *
 * - The key is the lines themselves and the language wanted: the same
 *   words in another song are the same translation, and another document
 *   of the same song is another one.
 * - A row keeps what produced it (the model and the prompt's version), so
 *   a better prompt can redo what an older one made.
 * - Lines that had no translation are remembered too, for a while, so a
 *   song the model cannot do is not asked for on every play.
 */

import type { Sql } from '../cache/sql.ts';

export interface Stored {
  /** One answer per line asked, in order; undefined when there was none to make. */
  answers?: string[];
  model: string;
  prompt: number;
  /** Seconds since the epoch. */
  fetchedAt: number;
}

export interface TranslationStore {
  get(key: string): Promise<Stored | undefined>;
  put(key: string, stored: Stored): Promise<void>;
}

/** The key for some lines in some language: a digest, so the rows stay small. */
export async function keyOf(lines: string[], language: string): Promise<string> {
  const text = `${language.trim().toLowerCase()}\u001f${lines.map(line => line.trim()).join('\n')}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The most translations kept in memory. Past it, the oldest are dropped. */
const MAX_ROWS = 5_000;

export class MemoryTranslations implements TranslationStore {
  private readonly rows = new Map<string, Stored>();

  async get(key: string): Promise<Stored | undefined> {
    const row = this.rows.get(key);
    return row === undefined ? undefined : structuredClone(row);
  }

  async put(key: string, stored: Stored): Promise<void> {
    this.rows.delete(key);
    this.rows.set(key, structuredClone(stored));
    if (this.rows.size > MAX_ROWS) {
      const oldest = this.rows.keys().next().value;
      if (oldest !== undefined) {
        this.rows.delete(oldest);
      }
    }
  }
}

export const TRANSLATIONS_SQL = `CREATE TABLE IF NOT EXISTS translations (
  key TEXT NOT NULL PRIMARY KEY,
  found INTEGER NOT NULL,
  answers TEXT,
  model TEXT NOT NULL,
  prompt INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
)`;

/** The store in SQL: plain SQLite, for D1 in the Worker and a file in the daemon. */
export class SqlTranslations implements TranslationStore {
  private readonly sql: Sql;
  private ready: Promise<void> | undefined;

  constructor(sql: Sql) {
    this.sql = sql;
  }

  /** Creates the table the first time, once per instance. */
  private ensure(): Promise<void> {
    this.ready ??= this.sql.run(TRANSLATIONS_SQL, []).catch(error => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  async get(key: string): Promise<Stored | undefined> {
    await this.ensure();
    const rows = await this.sql.all('SELECT found, answers, model, prompt, fetched_at FROM translations WHERE key = ?1', [key]);
    const row = rows[0];
    if (!row) {
      return undefined;
    }
    const stored: Stored = { model: String(row.model), prompt: Number(row.prompt), fetchedAt: Number(row.fetched_at) };
    if (Number(row.found) !== 0) {
      try {
        const answers: unknown = JSON.parse(String(row.answers));
        if (!Array.isArray(answers) || answers.some(a => typeof a !== 'string')) {
          return undefined;
        }
        stored.answers = answers as string[];
      } catch {
        // A row that cannot be read is not a row.
        return undefined;
      }
    }
    return stored;
  }

  async put(key: string, stored: Stored): Promise<void> {
    await this.ensure();
    await this.sql.run(
      `INSERT INTO translations (key, found, answers, model, prompt, fetched_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(key) DO UPDATE SET found = excluded.found, answers = excluded.answers, model = excluded.model, prompt = excluded.prompt, fetched_at = excluded.fetched_at`,
      [key, stored.answers ? 1 : 0, stored.answers ? JSON.stringify(stored.answers) : null, stored.model, stored.prompt, stored.fetchedAt]
    );
  }
}
