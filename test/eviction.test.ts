/** What the cache lets go of when it grows: what nobody asks for. */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MemoryCache } from '../src/cache/memory.ts';
import { SqlCache } from '../src/cache/sql.ts';
import type { Sql, Value } from '../src/cache/sql.ts';
import { Resolver } from '../src/resolver/resolver.ts';
import { Fake, LINES, candidate, found } from './helpers.ts';

const DAY = 24 * 3_600;
const START = 1_800_000_000;
const song = (n: number) => ({ key: `song:someone\u001f${n}`, bucket: 200 });
const kept = { claim: {}, document: candidate(LINES).document, raw: 'x'.repeat(8_000) };

function store() {
  const db = new DatabaseSync(':memory:');
  const named = (params: Value[]) => Object.fromEntries(params.map((value, i) => [`?${i + 1}`, value]));
  const statements: string[] = [];
  const sql: Sql = {
    async all(query, params) { return db.prepare(query).all(named(params)) as Array<Record<string, unknown>>; },
    async run(query, params) { statements.push(query); db.prepare(query).run(named(params)); }
  };
  const one = (query: string) => Number(Object.values(db.prepare(query).get() as Record<string, unknown>)[0]);
  /** The bytes in use, as D1 counts them: a freed page is not one. */
  const size = async () => (one('PRAGMA page_count') - one('PRAGMA freelist_count')) * one('PRAGMA page_size');
  const keys = () => (db.prepare('SELECT key FROM lyrics WHERE found = 1 ORDER BY key').all() as Array<{ key: string }>).map(row => row.key);
  const usedAt = (key: string) => (db.prepare('SELECT used_at FROM lyrics WHERE key = ?').get(key) as { used_at: number }).used_at;
  return { db, sql, size, keys, usedAt, one, statements };
}

test('a table made before used_at gains it, and its rows are still read', async () => {
  const { db, sql, one } = store();
  db.exec(`CREATE TABLE lyrics (key TEXT NOT NULL, bucket INTEGER NOT NULL, provider TEXT NOT NULL, found INTEGER NOT NULL,
    document TEXT, claim TEXT, raw TEXT, parser INTEGER NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (key, bucket, provider))`);
  db.prepare('INSERT INTO lyrics VALUES (?, 200, ?, 1, ?, ?, NULL, 7, ?)').run(song(1).key, 'lines', JSON.stringify(kept.document), '{}', START);
  const [row] = await new SqlCache(sql).get(song(1));
  assert.equal(row?.usedAt, START, 'a row nobody dated counts from when it was fetched');
  // Another instance finds the column there and leaves it alone.
  assert.equal((await new SqlCache(sql).get(song(1))).length, 1);
  assert.equal(one("SELECT count(*) FROM pragma_table_info('lyrics') WHERE name = 'used_at'"), 1);
});

test('two instances that add the column at once both go on', async () => {
  const { db, sql } = store();
  db.exec(`CREATE TABLE lyrics (key TEXT NOT NULL, bucket INTEGER NOT NULL, provider TEXT NOT NULL, found INTEGER NOT NULL,
    document TEXT, claim TEXT, raw TEXT, parser INTEGER NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (key, bucket, provider))`);
  const answers = await Promise.all([new SqlCache(sql).get(song(1)), new SqlCache(sql).get(song(1))]);
  assert.deepEqual(answers, [[], []]);
});

for (const kind of ['sql', 'memory'] as const) {
  test(`a song asked for is dated once a week, not at every request (${kind})`, async () => {
    const clock = { s: START };
    const now = () => clock.s * 1_000;
    const { sql } = store();
    const cache = kind === 'sql' ? new SqlCache(sql, { now }) : new MemoryCache({ now });
    let touches = 0;
    const touch = cache.touch.bind(cache);
    cache.touch = identity => { touches += 1; return touch(identity); };
    const provider = new Fake('lines', 1, 'line', found(candidate(LINES)));
    const resolver = new Resolver({ providers: [provider], cache, now });
    const ask = async () => {
      const work: Array<Promise<unknown>> = [];
      const answer = await resolver.resolve({ title: 'Song', artist: 'Someone', duration_ms: 200_000 }, { minimumSync: 'unsynced' }, one => work.push(one));
      await Promise.all(work);
      assert.equal(answer.status, 'found');
    };
    await ask();
    clock.s += 6 * DAY;
    await ask();
    assert.equal(touches, 0);
    clock.s += 2 * DAY;
    await ask();
    await ask();
    assert.equal(touches, 1);
    assert.equal(provider.calls, 1, 'a date is not a reason to ask the provider');
  });
}

test('a date that cannot be written does not cost the answer', async () => {
  const clock = { s: START };
  const now = () => clock.s * 1_000;
  const cache = new MemoryCache({ now });
  cache.touch = async () => { throw new Error('the database is full'); };
  const resolver = new Resolver({ providers: [new Fake('lines', 1, 'line', found(candidate(LINES)))], cache, now });
  const ask = () => resolver.resolve({ title: 'Song', artist: 'Someone', duration_ms: 200_000 }, { minimumSync: 'unsynced' });
  await ask();
  clock.s += 8 * DAY;
  assert.equal((await ask()).status, 'found');
});

test('past the limit, the songs asked for longest ago go first', async () => {
  const clock = { s: START };
  const { sql, size, keys, usedAt } = store();
  const cache = new SqlCache(sql, { now: () => clock.s * 1_000 });
  for (let n = 100; n < 160; n++) {
    await cache.putFound(song(n), 'lines', kept);
    clock.s += 60;
  }
  clock.s += 8 * DAY;
  await cache.touch(song(100));
  assert.equal(usedAt(song(100).key), clock.s);
  const full = await size();
  const report = await cache.prune(size, { maxBytes: Math.floor(full * 0.8), batch: 5 });
  const left = keys();
  assert.ok(await size() <= full * 0.8 * 0.9, 'it goes some way below the limit, so it does not run at every turn');
  assert.ok(left.includes(song(100).key), 'the oldest song stays: somebody asked for it');
  assert.ok(left.includes(song(159).key));
  assert.ok(!left.includes(song(101).key));
  assert.deepEqual([report.before, report.after], [full, await size()]);
});

test('under the limit no lyrics go, and a "none" nobody believes any more does', async () => {
  const clock = { s: START };
  const { sql, size, keys, one } = store();
  const cache = new SqlCache(sql, { now: () => clock.s * 1_000 });
  await cache.putFound(song(1), 'lines', kept);
  await cache.putNone('empty', song(1));
  clock.s += 3 * DAY;
  await cache.putNone('empty', song(2));
  await cache.prune(size, { maxBytes: 100_000_000 });
  assert.deepEqual(keys(), [song(1).key]);
  assert.equal(one('SELECT count(*) FROM lyrics WHERE found = 0'), 1, 'the one still believed stays');
});

test('pruning stops when it does not help, and never runs without end', async () => {
  const { sql, keys, statements } = store();
  const cache = new SqlCache(sql, { now: () => START * 1_000 });
  for (let n = 100; n < 160; n++) {
    await cache.putFound(song(n), 'lines', kept);
  }
  // Something else fills the database: dropping lyrics changes nothing.
  await cache.prune(async () => 1_000_000, { maxBytes: 10, batch: 5 });
  assert.equal(keys().length, 55);
  statements.length = 0;
  let bytes = 1_000_000;
  await cache.prune(async () => bytes--, { maxBytes: 10, batch: 1, batches: 7 });
  assert.equal(keys().length, 48);
  assert.ok(statements.length <= 10);
});
