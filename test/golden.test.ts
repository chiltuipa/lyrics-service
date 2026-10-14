// The answers the contract's two sides agree on, kept as files. This suite
// makes them with the real providers on recorded answers and checks the
// files still say the same; Chilpa's client reads the very same files in
// its own tests. `UPDATE_GOLDEN=1 npm test` rewrites them.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { handle } from '../src/api/handler.ts';
import { MemoryCache } from '../src/cache/memory.ts';
import { Lrclib } from '../src/providers/lrclib/index.ts';
import { Musixmatch } from '../src/providers/musixmatch/index.ts';
import { Resolver } from '../src/resolver/resolver.ts';
import { Translation } from '../src/translate/service.ts';
import { MemoryTranslations } from '../src/translate/store.ts';
import { FakeTranslator, HERE, Routed, fixture, reply } from './helpers.ts';

const mxm = (name: string) => reply(200, fixture(`musixmatch/${name}.json`));
const record = (more: Record<string, unknown>) =>
  reply(200, JSON.stringify({ trackName: 'Small Hours', artistName: 'Example Artist', albumName: 'Example Album', duration: 7, instrumental: false, hasWordSync: false, ...more }));

const SMALL = { title: 'Small Hours', artist: 'Example Artist', album: 'Example Album', duration_ms: 7_200, isrc: 'QZES72500001' };
const WASTED = { title: 'Wasted Years', artist: 'Iron Maiden', album: 'Somewhere in Time', duration_ms: 306_834 };

const CASES: Array<{ name: string; track: object; lrclib: Routed; musixmatch: Routed; status: number }> = [
  { name: 'found-line', track: WASTED, lrclib: new Routed({ '/api/get': reply(200, fixture('lrclib/get-line-synced.json')) }), musixmatch: new Routed({ 'matcher.track.get': mxm('matcher-not-found') }), status: 200 },
  { name: 'found-word-lyricsfile', track: SMALL, lrclib: new Routed({ '/api/get': record({ hasWordSync: true, lyricsfile: fixture('lrclib/word-synced.lyricsfile.yaml') }) }), musixmatch: new Routed({ 'matcher.track.get': mxm('matcher-not-found') }), status: 200 },
  { name: 'found-word-richsync', track: SMALL, lrclib: new Routed({ '/api/get': record({ syncedLyrics: '[00:04.20]Stay until the morning\n[00:08.00]Placeholder words' }) }), musixmatch: new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('richsync') }), status: 200 },
  { name: 'found-plain', track: SMALL, lrclib: new Routed({ '/api/get': record({ plainLyrics: 'Stay until the morning\n\nPlaceholder words' }) }), musixmatch: new Routed({ 'matcher.track.get': mxm('matcher-not-found') }), status: 200 },
  { name: 'none', track: SMALL, lrclib: new Routed({ '/api/search': reply(200, '[]') }), musixmatch: new Routed({ 'matcher.track.get': mxm('matcher-not-found') }), status: 200 },
  { name: 'failed', track: SMALL, lrclib: new Routed({ '/api/get': reply(503, '', 30_000) }), musixmatch: new Routed({ 'matcher.track.get': mxm('matcher-not-found') }), status: 503 }
];

for (const one of CASES) {
  test(`golden: ${one.name}`, async () => {
    const resolver = new Resolver({ providers: [new Lrclib(one.lrclib, { priority: 1 }), new Musixmatch(one.musixmatch, { priority: 2, apiKey: 'test-key-not-a-secret' })], cache: new MemoryCache() });
    const request = { schema: 1, track: one.track, preferences: { minimum_sync: 'unsynced', language: null } };
    const response = await handle(
      new Request('https://lyrics.chilpa.app/v1/lyrics/resolve', { method: 'POST', headers: { 'User-Agent': 'Chilpa/golden', 'Content-Type': 'application/json' }, body: JSON.stringify(request) }),
      { resolver },
      `golden-${one.name}`
    );
    assert.equal(response.status, one.status);
    const retryAfter = response.headers.get('Retry-After');
    const made = `${JSON.stringify({ request, status: response.status, ...(retryAfter ? { retry_after: retryAfter } : {}), response: await response.json() }, null, 1)}\n`;
    const path = join(HERE, 'golden', `${one.name}.json`);
    if (process.env.UPDATE_GOLDEN === '1' || !existsSync(path)) {
      writeFileSync(path, made);
    }
    assert.equal(made, readFileSync(path, 'utf8'), 'the contract changed: review it, then UPDATE_GOLDEN=1');
  });
}

// The translate side of the contract, with a translator that answers what
// each case says.
const TRANSLATE_REQUEST = { schema: 1, language: 'es', from: 'en', track: { title: 'Small Hours', artist: 'Example Artist' }, lines: ['Stay until the morning', 'Oh, oh, oh', 'Placeholder words', 'Stay until the morning'] };
const TRANSLATE_CASES: Array<{ name: string; translator: FakeTranslator; status: number }> = [
  { name: 'translate-found', translator: new FakeTranslator({ status: 'found', lines: ['Quédate hasta la mañana', 'Oh, oh, oh', 'Palabras de relleno'] }), status: 200 },
  { name: 'translate-none', translator: new FakeTranslator({ status: 'none' }), status: 200 },
  { name: 'translate-later', translator: new FakeTranslator({ status: 'failed', error: 'the translation is still being made', retryAfterMs: 5_000 }), status: 503 }
];

for (const one of TRANSLATE_CASES) {
  test(`golden: ${one.name}`, async () => {
    const resolver = new Resolver({ providers: [], cache: new MemoryCache() });
    const translation = new Translation({ translator: one.translator, store: new MemoryTranslations() });
    const response = await handle(
      new Request('https://lyrics.chilpa.app/v1/lyrics/translate', { method: 'POST', headers: { 'User-Agent': 'Chilpa/golden', 'Content-Type': 'application/json' }, body: JSON.stringify(TRANSLATE_REQUEST) }),
      { resolver, translation },
      `golden-${one.name}`
    );
    assert.equal(response.status, one.status);
    const retryAfter = response.headers.get('Retry-After');
    const made = `${JSON.stringify({ request: TRANSLATE_REQUEST, status: response.status, ...(retryAfter ? { retry_after: retryAfter } : {}), response: await response.json() }, null, 1)}\n`;
    const path = join(HERE, 'golden', `${one.name}.json`);
    if (process.env.UPDATE_GOLDEN === '1' || !existsSync(path)) {
      writeFileSync(path, made);
    }
    assert.equal(made, readFileSync(path, 'utf8'), 'the contract changed: review it, then UPDATE_GOLDEN=1');
  });
}
