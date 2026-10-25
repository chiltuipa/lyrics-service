import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { handle } from '../src/api/handler.ts';
import { MemoryCache } from '../src/cache/memory.ts';
import { SqlRejections, MemoryRejections, fingerprint } from '../src/cache/rejections.ts';
import type { Rejections } from '../src/cache/rejections.ts';
import { identityOf } from '../src/cache/cache.ts';
import { Resolver } from '../src/resolver/resolver.ts';
import { Fake, LINES, WORDS, candidate, found, track } from './helpers.ts';

function sqlStore(): Rejections {
  const db = new DatabaseSync(':memory:');
  const named = (params: Array<string | number | null>) => Object.fromEntries(params.map((value, index) => [`?${index + 1}`, value]));
  return new SqlRejections({
    all: async (query, params) => db.prepare(query).all(named(params)) as Array<Record<string, unknown>>,
    run: async (query, params) => void db.prepare(query).run(named(params))
  });
}

const post = (path: string, body: unknown) => new Request(`https://example.test${path}`, {
  method: 'POST', headers: { 'User-Agent': 'Chilpa/test', 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});

for (const [name, store] of [['memory', () => new MemoryRejections()], ['sqlite', sqlStore]] as const) {
  test(`${name}: concurrent feedback stays bounded without erasing recorded exclusions`, async () => {
    const rejections = store();
    const identity = identityOf(track());
    const results = await Promise.allSettled(Array.from({ length: 270 }, (_, index) =>
      rejections.put(identity, { provider: 'first', fingerprint: index.toString(16).padStart(64, '0') })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 256);
    const known = await rejections.get(identity);
    assert.equal(known.length, 256);
    await rejections.put(identity, known[0]!);
    assert.equal((await rejections.get(identity)).length, 256, 'an idempotent retry still succeeds at the limit');
  });

  test(`${name}: rejected lyrics never win again, including after a new resolver and an upstream repeat`, async () => {
    const rejections = store();
    const cache = new MemoryCache();
    const preferred = new Fake('first', 1, 'word', found(candidate(WORDS)));
    const alternative = new Fake('second', 2, 'line', found(candidate(LINES)));
    const build = () => new Resolver({ providers: [preferred, alternative], cache, rejections });
    const first = await build().resolve(track(), { minimumSync: 'unsynced' });
    assert.equal(first.status, 'found');
    if (first.status !== 'found') return;
    const id = first.document.source!.result_id!;
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.equal(await build().reject(track(), 'first', '0'.repeat(64)), false);
    assert.equal(await build().reject({ ...track(), title: 'Another Song' }, 'first', id), false);
    const service = { resolver: build() };
    const body = { schema: 1, track: track(), provider: 'first', fingerprint: id };
    const rejected = await handle(post('/v1/lyrics/reject', body), service, `report-${name}`);
    assert.equal(rejected.status, 200);
    assert.deepEqual(await rejected.json(), { schema: 1, status: 'rejected' });
    assert.equal((await handle(post('/v1/lyrics/reject', body), service, `retry-${name}`)).status, 200);
    const again = await build().resolve(track(), { minimumSync: 'unsynced' });
    assert.equal(again.status === 'found' && again.document.source!.provider, 'second');
    preferred.answer = found(candidate('[00:01.00]<00:01.00>A corrected answer'));
    const corrected = await build().resolve(track(), { minimumSync: 'unsynced' });
    assert.equal(corrected.status === 'found' && corrected.document.source!.provider, 'first', 'the provider can supply a different result');
    assert.equal((await handle(post('/v1/lyrics/reject', { ...body, fingerprint: '../invalid' }), service)).status, 400);
  });
}

test('result ids use the same SHA-256 contract as the client', async () => {
  assert.equal(await fingerprint(candidate('abc').document), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('failed report storage returns a retryable error instead of acknowledging an exclusion', async () => {
  const rejections: Rejections = { get: async () => [], put: async () => { throw new Error('disk unavailable'); } };
  const resolver = new Resolver({ providers: [new Fake('first', 1, 'word', found(candidate(WORDS)))], cache: new MemoryCache(), rejections });
  const result = await resolver.resolve(track(), { minimumSync: 'unsynced' });
  assert.equal(result.status, 'found');
  if (result.status !== 'found') return;
  const response = await handle(post('/v1/lyrics/reject', { schema: 1, track: track(), provider: 'first',
    fingerprint: result.document.source!.result_id }), { resolver }, 'unavailable-report-store');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '60');
});
