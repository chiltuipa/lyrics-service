/**
 * The service as a standalone process, for a VPS or any machine with Node:
 *
 *   PORT=8787 LYRICS_DB=/var/lib/chilpa-lyrics/cache.db node src/daemon.ts
 *
 * MUSIXMATCH_API_KEY, DISABLED_PROVIDERS, ANTHROPIC_API_KEY,
 * ANTHROPIC_WORKSPACE_ID, TRANSLATOR and TRANSLATION_MODEL mean what they
 * mean in the Worker.
 *
 * The same contract as the Worker, served by the same `handle`. The cache
 * is a SQLite file (LYRICS_DB), or memory without one. HOST defaults to
 * 127.0.0.1: put a reverse proxy with TLS in front of it.
 */

import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { handle, json } from './api/handler.ts';
import { MemoryCache } from './cache/memory.ts';
import { SqlRejections } from './cache/rejections.ts';
import { SqlCache } from './cache/sql.ts';
import type { Sql, Value } from './cache/sql.ts';
import { build } from './service.ts';
import { SqlTranslations } from './translate/store.ts';

/** A SQLite file as a driver. */
function sqlite(path: string): Sql {
  const database = new DatabaseSync(path);
  database.exec('PRAGMA journal_mode = WAL');
  // Numbered parameters repeat in a statement; node:sqlite binds them by name.
  const named = (params: Value[]) => Object.fromEntries(params.map((value, i) => [`?${i + 1}`, value]));
  return {
    async all(query, params) {
      return database.prepare(query).all(named(params)) as Array<Record<string, unknown>>;
    },
    async run(query, params) {
      database.prepare(query).run(named(params));
    }
  };
}

const port = Number(process.env.PORT ?? '8787');
const host = process.env.HOST ?? '127.0.0.1';
const database = process.env.LYRICS_DB ? sqlite(process.env.LYRICS_DB) : undefined;
const service = build({
  cache: database ? new SqlCache(database) : new MemoryCache(),
  ...(database ? { rejections: new SqlRejections(database) } : {}),
  musixmatchApiKey: process.env.MUSIXMATCH_API_KEY,
  disabled: process.env.DISABLED_PROVIDERS,
  ...(database ? { translations: new SqlTranslations(database) } : {}),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  anthropicWorkspaceId: process.env.ANTHROPIC_WORKSPACE_ID,
  translator: process.env.TRANSLATOR,
  translationModel: process.env.TRANSLATION_MODEL
});

createServer(async (incoming, outgoing) => {
  let response: Response;
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) {
      chunks.push(chunk as Buffer);
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (typeof value === 'string') {
        headers.set(key, value);
      }
    }
    const method = incoming.method ?? 'GET';
    const request = new Request(`http://${incoming.headers.host ?? 'localhost'}${incoming.url ?? '/'}`, {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: Buffer.concat(chunks) })
    });
    response = await handle(request, service, incoming.socket.remoteAddress ?? 'unknown');
  } catch (error) {
    console.error('daemon error:', error);
    response = json({ error: 'Internal server error' }, 500);
  }
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(await response.text());
}).listen(port, host, () => console.log(`chilpa-lyrics listening on http://${host}:${port}`));
