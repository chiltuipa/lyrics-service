import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handle } from '../src/api/handler.ts';
import type { Service } from '../src/api/handler.ts';
import type { LyricsCache } from '../src/cache/cache.ts';
import { MemoryCache } from '../src/cache/memory.ts';
import { fingerprint } from '../src/cache/rejections.ts';
import { SqlCache } from '../src/cache/sql.ts';
import type { Sql } from '../src/cache/sql.ts';
import type { Provider } from '../src/providers/provider.ts';
import { Resolver } from '../src/resolver/resolver.ts';
import { Fake, HERE, LINES, WORDS, candidate, failure, found, none } from './helpers.ts';

function service(providers: Provider[], cache: LyricsCache = new MemoryCache()): Service {
  return { resolver: new Resolver({ providers, cache, providerTimeoutMs: 300, deadlineMs: 500 }) };
}

const SONG = { schema: 1, track: { title: 'Song', artist: 'Someone', duration_ms: 200_000 } };

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://lyrics.chilpa.app/v1/lyrics/resolve', {
    method: 'POST',
    headers: { 'User-Agent': 'Chilpa/test', 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

const get = (path: string, agent = 'Chilpa/test') => new Request(`https://lyrics.chilpa.app${path}`, { headers: { 'User-Agent': agent } });

test('found is the document, with who gave it', async () => {
  const response = await handle(post(SONG), service([new Fake('lines', 1, 'line', found(candidate(LINES)))]));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    schema: 1,
    status: 'found',
    document: {
      schema: 1,
      timing: 'line',
      lines: [{ start_ms: 1_000, text: 'Line timed' }],
      source: { provider: 'lines', name: 'LINES', claim: { title: 'Song', artist: 'Someone', duration_ms: 200_000 }, result_id: await fingerprint(candidate(LINES).document) }
    }
  });
});

test('none is an answer, and a failure is an HTTP failure', async () => {
  const empty = await handle(post(SONG), service([new Fake('a', 1, 'line', none)]));
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { schema: 1, status: 'none' });

  const down = await handle(post(SONG), service([new Fake('a', 1, 'line', none), new Fake('b', 2, 'word', failure('down', 42_000))]));
  assert.equal(down.status, 503, 'never "none"');
  assert.equal(down.headers.get('Retry-After'), '42');
  assert.equal((await down.json() as { status?: string }).status, undefined);
});

test('the whole identity is taken, and identifiers that are not are left out', async () => {
  let seen: unknown;
  const spy = new Fake('spy', 1, 'line', none);
  spy.lookup = async asked => ((seen = asked), none);
  const track = { title: ' Song ', artist: 'Someone', album: 'An Album', duration_ms: 200_000.4, isrc: 'gb-aye-85-00152', mbid: 'B1A9C0E9-D987-4042-AE91-78D6A3267D69' };
  await handle(post({ schema: 1, track, preferences: { minimum_sync: 'unsynced', language: null } }), service([spy]));
  assert.deepEqual(seen, { title: 'Song', artist: 'Someone', album: 'An Album', duration_ms: 200_000, isrc: 'GBAYE8500152', mbid: 'b1a9c0e9-d987-4042-ae91-78d6a3267d69' });

  await handle(post({ schema: 1, track: { title: 'Song', artist: 'Someone', isrc: 'not-an-isrc', mbid: '123', album: null, duration_ms: null } }), service([spy]));
  assert.deepEqual(seen, { title: 'Song', artist: 'Someone' });
});

test('the least timing asked for is kept', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const words = new Fake('words', 2, 'word', found(candidate(WORDS)));
  const asked = { ...SONG, preferences: { minimum_sync: 'word' } };
  assert.equal((await (await handle(post(asked), service([lines]))).json() as { status: string }).status, 'none');
  assert.equal((await (await handle(post(asked), service([lines, words]))).json() as { document: { timing: string } }).document.timing, 'word');
});

test('only requested lyrics providers answer, including cached results', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const words = new Fake('words', 2, 'word', found(candidate(WORDS)));
  const one = service([lines, words]);
  const request = (providers: string[]) => post({ ...SONG, preferences: { minimum_sync: 'unsynced', providers } });
  const word = await (await handle(request(['words']), one)).json() as { document: { source: { provider: string } } };
  assert.equal(word.document.source.provider, 'words');
  const line = await (await handle(request(['lines']), one)).json() as { document: { source: { provider: string } } };
  assert.equal(line.document.source.provider, 'lines');
  const empty = await (await handle(request([]), one)).json() as { status: string };
  assert.equal(empty.status, 'none');
});

test('a request that cannot be read is 400, with the reason', async () => {
  const one = service([new Fake('a', 1, 'line', none)]);
  const cases: Array<[unknown, RegExp]> = [
    ['not json', /JSON/],
    [[], /object/],
    [{ schema: 2, track: SONG.track }, /schema/],
    [{ schema: 1 }, /track is required/],
    [{ schema: 1, track: { title: 'Song' } }, /track\.artist is required/],
    [{ schema: 1, track: { title: '  ', artist: 'Someone' } }, /track\.title is required/],
    [{ schema: 1, track: { ...SONG.track, duration_ms: -5 } }, /duration_ms/],
    [{ schema: 1, track: { ...SONG.track, duration_ms: '200000' } }, /duration_ms/],
    [{ ...SONG, preferences: { minimum_sync: 'karaoke' } }, /minimum_sync/],
    [{ ...SONG, preferences: { providers: ['Bad ID'] } }, /providers/]
  ];
  for (const [body, reason] of cases) {
    const response = await handle(post(body), one);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match((await response.json() as { error: string }).error, reason);
  }
  assert.equal((await handle(post('x'.repeat(20_000)), one)).status, 413);
});

test('only Chilpa is served, and only what exists', async () => {
  const one = service([new Fake('a', 1, 'line', none)]);
  assert.equal((await handle(post(SONG, { 'User-Agent': 'curl/8' }), one)).status, 403);
  assert.equal((await handle(get('/v1/lyrics/resolve'), one)).status, 405);
  assert.equal((await handle(get('/v1/nothing'), one)).status, 404);
  const root = await (await handle(get('/'), one)).json() as { service: string; endpoints: string[] };
  assert.equal(root.service, 'Chilpa Lyrics');
  assert.ok(root.endpoints.includes('POST /v1/lyrics/resolve'));
});

test('a busy client is slowed down', async () => {
  const one: Service = { ...service([new Fake('a', 1, 'line', none)]), perMinute: 2 };
  assert.equal((await handle(post(SONG), one, 'client-a')).status, 200);
  assert.equal((await handle(post(SONG), one, 'client-a')).status, 200);
  const third = await handle(post(SONG), one, 'client-a');
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers.get('Retry-After')) > 0);
  assert.equal((await handle(post(SONG), one, 'client-b')).status, 200, 'another client is not');
});

test('health says who can be asked, and no more', async () => {
  const bare = new Fake('bare', 3, 'word', none);
  bare.isConfigured = false;
  const one = service([new Fake('ok', 1, 'line', none), new Fake('busy', 2, 'word', failure('429 from upstream', 60_000)), bare]);
  await handle(post(SONG), one);
  const health = await (await handle(get('/v1/health'), one)).json() as { providers: Array<Record<string, unknown>> };
  assert.deepEqual(health.providers.map(p => [p.id, p.state, p.finest]), [['ok', 'ok', 'line'], ['busy', 'paused', 'word'], ['bare', 'unconfigured', 'word']]);
  assert.equal(health.providers[1]?.error, '429 from upstream');
});

// The same contract over another backend: SQLite instead of memory, and a
// standalone process instead of a Worker.

function sqlite(): Sql {
  const database = new DatabaseSync(':memory:');
  const named = (params: unknown[]) => Object.fromEntries(params.map((value, i) => [`?${i + 1}`, value])) as Record<string, string | number | null>;
  return {
    all: async (query, params) => database.prepare(query).all(named(params)) as Array<Record<string, unknown>>,
    run: async (query, params) => void database.prepare(query).run(named(params))
  };
}

test('the SQL cache keeps found and none, per provider and length', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const empty = new Fake('empty', 2, 'word', none);
  const cache = new SqlCache(sqlite());
  const writes: Array<Promise<unknown>> = [];
  const one = service([lines, empty], cache);
  const first = await handle(post(SONG), one, 'sql', work => writes.push(work));
  await Promise.all(writes);
  const second = await handle(post(SONG), one, 'sql');
  assert.deepEqual(await second.json(), await first.json(), 'the cached answer is the same answer');
  assert.deepEqual([lines.calls, empty.calls], [1, 1]);

  const rows = await cache.get({ key: 'song:someone\u001fsong', bucket: 201 });
  assert.deepEqual(rows.map(r => [r.provider, r.bucket, r.found?.document.timing]).sort(), [['empty', 200, undefined], ['lines', 200, 'line']]);
  await cache.invalidate({ key: 'song:someone\u001fsong', bucket: 200 }, 'empty');
  assert.equal((await cache.get({ key: 'song:someone\u001fsong', bucket: 200 })).length, 1);
  await cache.invalidate({ key: 'song:someone\u001fsong', bucket: 200 });
  assert.deepEqual(await cache.get({ key: 'song:someone\u001fsong', bucket: 200 }), []);
});

test('the standalone daemon speaks the same contract', async t => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const daemon = spawn(process.execPath, [join(HERE, '..', 'src', 'daemon.ts')], { env: { ...process.env, PORT: String(port), LYRICS_DB: ':memory:', DISABLED_PROVIDERS: 'qq, nobody' }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => daemon.kill());
  await new Promise<void>((resolve, reject) => {
    daemon.stdout.once('data', () => resolve());
    daemon.once('exit', code => reject(new Error(`the daemon exited with ${code}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const headers = { 'User-Agent': 'Chilpa/test', 'Content-Type': 'application/json' };
  const root = await fetch(`${base}/`, { headers });
  assert.equal((await root.json() as { service: string }).service, 'Chilpa Lyrics');
  const health = await (await fetch(`${base}/v1/health`, { headers })).json() as { providers: Array<{ id: string; state: string }> };
  assert.deepEqual(health.providers.map(p => [p.id, p.state]), [['lrclib', 'ok'], ['musixmatch', 'unconfigured'], ['amll', 'ok'], ['netease', 'ok'], ['kugou', 'ok']], 'in priority order, without the one left out');
  const bad = await fetch(`${base}/v1/lyrics/resolve`, { method: 'POST', headers, body: '{"schema":1}' });
  assert.equal(bad.status, 400);
  assert.equal((await fetch(`${base}/v1/lyrics/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'curl/8' }, body: '{}' })).status, 403);
});

test('the Worker is chiltuipa\'s own: not Chilpa\'s address or database, and only the open sources', () => {
  const wrangler = readFileSync(join(HERE, '..', 'wrangler.toml'), 'utf8').replace(/^#.*$/gm, '');
  assert.match(wrangler, /^name = "chiltuipa-lyrics"$/m);
  assert.doesNotMatch(wrangler, /chilpa\.app|c403544f/);
  assert.match(wrangler, /DISABLED_PROVIDERS = "musixmatch netease qq kugou"/);
  assert.match(wrangler, /TRANSLATOR = "off"/);
});

import { MemoryTranslations } from '../src/translate/store.ts';
import { Translation } from '../src/translate/service.ts';
import { FakeTranslator } from './helpers.ts';

function translating(translator: FakeTranslator): Service {
  return { resolver: new Resolver({ providers: [], cache: new MemoryCache() }), translation: new Translation({ translator, store: new MemoryTranslations(), deadlineMs: 500 }) };
}

const LYRICS = { schema: 1, language: 'es', from: 'en', track: { title: 'Song', artist: 'Someone' }, lines: ['Hello darkness', 'Goodbye'] };

function translate(body: unknown, method = 'POST'): Request {
  return new Request('https://lyrics.chilpa.app/v1/lyrics/translate', {
    method,
    headers: { 'User-Agent': 'Chilpa/test', 'Content-Type': 'application/json' },
    body: method === 'GET' ? null : JSON.stringify(body)
  });
}

test('translate: found is the layer, by position', async () => {
  const response = await handle(translate(LYRICS), translating(new FakeTranslator({ status: 'found', lines: ['Hola, oscuridad', 'Adiós'] })));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    schema: 1,
    status: 'found',
    layer: { kind: 'translation', language: 'es', provider: 'fake', lines: [{ line: 0, text: 'Hola, oscuridad' }, { line: 1, text: 'Adiós' }] }
  });
});

test('translate: none is an answer, a failure is an HTTP failure, and a bad body is said', async () => {
  const none = await handle(translate(LYRICS), translating(new FakeTranslator({ status: 'none' })));
  assert.equal(none.status, 200);
  assert.deepEqual(await none.json(), { schema: 1, status: 'none' });

  const down = await handle(translate(LYRICS), translating(new FakeTranslator({ status: 'failed', error: 'no credit left', retryAfterMs: 42_000 })));
  assert.equal(down.status, 503);
  assert.equal(down.headers.get('Retry-After'), '42');

  const bad = await handle(translate({ schema: 1, language: 'es' }), translating(new FakeTranslator({ status: 'none' })));
  assert.equal(bad.status, 400);
  assert.match((await bad.json() as { error: string }).error, /lines/);

  const wrongMethod = await handle(translate(LYRICS, 'GET'), translating(new FakeTranslator({ status: 'none' })));
  assert.equal(wrongMethod.status, 405);
});

test('translate: a service without a translator has no translation', async () => {
  const response = await handle(translate(LYRICS), service([]));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { schema: 1, status: 'none' });
});

test('the root names the endpoint and health shows the translator', async () => {
  const fake = new FakeTranslator({ status: 'none' });
  const root = await handle(get('/'), translating(fake));
  assert.ok((await root.json() as { endpoints: string[] }).endpoints.includes('POST /v1/lyrics/translate'));
  const health = await handle(get('/v1/health'), translating(fake));
  assert.deepEqual((await health.json() as { translator: unknown }).translator, { id: 'fake', model: 'fake-model', state: 'ok' });
  fake.isConfigured = false;
  const off = await handle(get('/v1/health'), translating(fake));
  assert.deepEqual((await off.json() as { translator: unknown }).translator, { id: 'fake', model: 'fake-model', state: 'unconfigured' });
});
