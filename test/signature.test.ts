import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { REFUSAL, TIME_HEADER, WINDOW_S, signedBy, unsignedAnswered, withTime } from '../src/signature.ts';
import worker from '../src/worker.ts';

// The same vectors are in Chilpa's crates/chilpa-api/src/service_signature.rs.
const COUNTING = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const OTHER = 'ff'.repeat(32);
const T = 1_700_000_000;

function signed(url: string, method: string, time: number, signature: string, body?: string): Request {
  return new Request(url, { method, headers: { 'User-Agent': 'Chilpa', Authorization: `Chilpa-Signature t=${time}, v1=${signature}` },
    ...(body !== undefined ? { body } : {}) });
}

function sign(key: string, method: string, url: string, time: number): string {
  const { hostname, pathname } = new URL(url);
  return createHmac('sha256', Buffer.from(key, 'hex')).update(`chilpa-service-v1\n${method}\n${hostname}\n${pathname}\n${time}`).digest('hex');
}

test('the vectors Chilpa signs are recognized, and name the key that made them', async () => {
  const post = signed('https://lyrics.chilpa.app/v1/lyrics/resolve', 'POST', T, '1463868fb51b036297d83a04bcceb054bb5ed579294c3ec8cd4ccd3b120d57a1', '{}');
  assert.equal(await signedBy(post, `ci:${OTHER} dev:${COUNTING}`, T * 1_000), 'dev');
  const get = signed('https://api.chilpa.app/lastfm?method=track.scrobble', 'GET', T, 'dee612c81e2d81b791f21b2b0377ad09ac0b6b8137fae824c8d8de3daf379556');
  assert.equal(await signedBy(get, `ci:${COUNTING}`, T * 1_000), 'ci');
  assert.equal(await signedBy(post, `ci:${OTHER}`, T * 1_000), undefined);
  assert.equal(await signedBy(post, 'ci:short dev:', T * 1_000), undefined, 'pairs of another shape are left out');
});

test('a signature covers method, host, path and time, within the window', async () => {
  const url = 'https://lyrics.chilpa.app/v1/lyrics/translate';
  const keys = `ci:${COUNTING}`;
  const good = sign(COUNTING, 'POST', url, T);
  assert.equal(await signedBy(signed(url, 'POST', T, good, '{}'), keys, T * 1_000), 'ci');
  assert.equal(await signedBy(signed('https://lyrics.chilpa.app/v1/lyrics/resolve', 'POST', T, good, '{}'), keys, T * 1_000), undefined, 'path');
  assert.equal(await signedBy(signed(url, 'GET', T, good), keys, T * 1_000), undefined, 'method');
  assert.equal(await signedBy(signed(url, 'POST', T, good, '{}'), keys, (T + WINDOW_S + 1) * 1_000), undefined, 'too late');
  assert.equal(await signedBy(signed(url, 'POST', T, good, '{}'), keys, (T - WINDOW_S - 1) * 1_000), undefined, 'too early');
  const old = new Request(url, { method: 'POST', body: '{}', headers: { 'X-Chilpa-Time': String(T), 'X-Chilpa-Signature': `v1=${good}` } });
  assert.equal(await signedBy(old, keys, T * 1_000), undefined, 'only Authorization carries a signature');
});

test('unsigned requests are answered until the date, and always without one', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  assert.equal(unsignedAnswered(undefined, now), true);
  assert.equal(unsignedAnswered('2026-12-31', now), true);
  assert.equal(unsignedAnswered('2026-11-30', now), false);
  assert.equal(unsignedAnswered('soon', now), true);
});

test('every reply carries the clock', () => {
  const reply = withTime(new Response('{}', { status: 503, headers: { 'Retry-After': '60' } }), T * 1_000);
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get('Retry-After'), '60');
  assert.equal(reply.headers.get(TIME_HEADER), String(T));
});

test('past the date, the worker refuses what no key signed and answers what one did', async () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const env = { SERVICE_KEYS: `ci:${COUNTING}`, UNSIGNED_UNTIL: '2000-01-01' };
  const url = 'https://lyrics.chilpa.app/';
  const refused = await worker.fetch(new Request(url, { headers: { 'User-Agent': 'Chilpa' } }) as never, env, ctx);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), REFUSAL);
  assert.match(refused.headers.get(TIME_HEADER) ?? '', /^\d+$/);

  const now = Math.floor(Date.now() / 1_000);
  const answered = await worker.fetch(signed(url, 'GET', now, sign(COUNTING, 'GET', url, now)) as never, env, ctx);
  assert.equal(answered.status, 200);
  assert.equal(((await answered.json()) as { service: string }).service, 'Chilpa Lyrics');
  assert.match(answered.headers.get(TIME_HEADER) ?? '', /^\d+$/);

  const open = await worker.fetch(new Request(url, { headers: { 'User-Agent': 'Chilpa' } }) as never, { SERVICE_KEYS: `ci:${COUNTING}` }, ctx);
  assert.equal(open.status, 200, 'without the date, unsigned requests are answered as before');
});
