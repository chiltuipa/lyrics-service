import assert from 'node:assert/strict';
import test from 'node:test';
import { identityOf } from '../src/cache/cache.ts';
import { fingerprint } from '../src/cache/rejections.ts';
import { MemoryCache } from '../src/cache/memory.ts';
import type { Timing } from '../src/model/document.ts';
import { Lrclib } from '../src/providers/lrclib/index.ts';
import { Musixmatch } from '../src/providers/musixmatch/index.ts';
import type { Provider } from '../src/providers/provider.ts';
import { FOUND_FRESH_S, NONE_FOR_S, Resolver } from '../src/resolver/resolver.ts';
import type { Resolution } from '../src/resolver/resolver.ts';
import { Fake, LINES, PLAIN, Routed, WORDS, candidate, failure, fixture, found, none, reply, track } from './helpers.ts';

/** A resolver with a clock the test moves, and cache writes it can wait for. */
function setup(providers: Provider[], options: { parserVersion?: number } = {}) {
  const clock = { ms: 1_700_000_000_000 };
  const now = () => clock.ms;
  const cache = new MemoryCache({ now, ...options });
  const resolver = new Resolver({ providers, cache, now, providerTimeoutMs: 300, deadlineMs: 500 });
  const writes: Array<Promise<unknown>> = [];
  const resolve = async (asked = track(), minimumSync: Timing = 'unsynced'): Promise<Resolution> => {
    const resolution = await resolver.resolve(asked, { minimumSync }, work => writes.push(work));
    await Promise.all(writes.splice(0));
    return resolution;
  };
  return { clock, cache, resolver, resolve };
}

const from = (resolution: Resolution) => (resolution.status === 'found' ? resolution.document.source?.provider : resolution.status);

test('words beat lines when both are the right song', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const words = new Fake('words', 2, 'word', found(candidate(WORDS, 200_500)));
  const resolution = await setup([lines, words]).resolve();
  assert.equal(from(resolution), 'words');
  assert.equal(resolution.status === 'found' ? resolution.document.timing : undefined, 'word');
});

test('small edition length differences retain the words without claiming synchronization', async () => {
  for (const [ours, theirs] of [[218_917, 222_080], [197_183, 200_053]]) {
    const original = candidate(WORDS, theirs, { album: 'Another edition' });
    original.document.layers = [{ kind: 'translation', language: 'es', lines: [{ line: 0, text: 'Translated', segments: [{ text: 'Translated', start_ms: 1000, space_after: false }] }] }];
    const provider = new Fake('words', 1, 'word', found(original));
    const result = await setup([provider]).resolve(track({ duration_ms: ours, album: 'Our edition' }));
    assert.equal(result.status, 'found');
    if (result.status !== 'found') continue;
    assert.equal(result.document.timing, 'unsynced');
    assert.equal(result.document.lines[0]?.text, original.document.lines[0]?.text);
    assert.equal(result.document.lines[0]?.start_ms, undefined);
    assert.equal(result.document.lines[0]?.segments, undefined);
    assert.equal(result.document.layers?.[0]?.lines[0]?.segments, undefined);
    assert.equal(result.document.source?.claim?.duration_ms, theirs);
    assert.equal(original.document.timing, 'word', 'the provider document stays intact');
  }
});

test('a reliable timed answer wins over an earlier text fallback and the cache retains original timings', async () => {
  const fallback = new Fake('fallback', 1, 'word', found(candidate(WORDS, 203_001)));
  const lines = new Fake('lines', 2, 'line', found(candidate(LINES, 200_900)));
  assert.equal(from(await setup([fallback, lines]).resolve(track({ duration_ms: 200_900 }))), 'lines');
  const { resolve } = setup([fallback]);
  const text = await resolve(track({ duration_ms: 200_900 }));
  assert.equal(text.status === 'found' && text.document.timing, 'unsynced');
  const timed = await resolve(track({ duration_ms: 203_001 }));
  assert.equal(timed.status === 'found' && timed.document.timing, 'word');
  assert.equal(fallback.calls, 2, 'the second resolver reuses its original cached document');
});

test('text fallback preserves identity checks, the edition limit and an explicit synchronization requirement', async () => {
  for (const one of [candidate(WORDS, 210_000), candidate(WORDS, 203_000, { title: 'Another Song' }),
    candidate(WORDS, 203_000, { artist: 'Another Artist' }), candidate(WORDS, 203_000, { isrc: 'QZES79999999' })]) {
    const result = await setup([new Fake('words', 1, 'word', found(one))]).resolve(track({ isrc: 'QZES72500001' }));
    assert.equal(result.status, 'none');
  }
  const result = await setup([new Fake('words', 1, 'word', found(candidate(WORDS, 203_000)))]).resolve(track(), 'line');
  assert.equal(result.status, 'none');
});

test('the right song beats a better timed wrong one', async () => {
  const wrongLength = new Fake('a', 2, 'word', found(candidate(WORDS, 260_000)));
  const right = new Fake('b', 1, 'line', found(candidate(LINES, 200_000, { isrc: 'QZES72500001' })));
  assert.equal(from(await setup([wrongLength, right]).resolve(track({ isrc: 'QZES72500001' }))), 'b', 'timed for another length');

  const wrongTitle = new Fake('a', 1, 'word', found(candidate(WORDS, 200_000, { title: 'Something Else Entirely' })));
  const correct = new Fake('b', 2, 'line', found(candidate(LINES)));
  assert.equal(from(await setup([wrongTitle, correct]).resolve()), 'b', 'another song, whatever its priority');

  const wrongIsrc = new Fake('a', 1, 'word', found(candidate(WORDS, 200_000, { isrc: 'QZES79999999' })));
  assert.equal(from(await setup([wrongIsrc, correct]).resolve(track({ isrc: 'QZES72500001' }))), 'b', 'another recording');
});

test('a provider that fails does not take the others down with it', async () => {
  const failing = new Fake('words', 2, 'word', failure('down'));
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  assert.equal(from(await setup([failing, lines]).resolve()), 'lines');
});

test('the first to answer does not win by being first', async () => {
  const fastLines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const slowWords = new Fake('words', 2, 'word', found(candidate(WORDS)), 80);
  assert.equal(from(await setup([fastLines, slowWords]).resolve()), 'words', 'the lines were held while words could still come');
});

test('waiting ends when nobody left could change the winner', async () => {
  const words = new Fake('words', 1, 'word', found(candidate(WORDS)));
  const slowLines = new Fake('slow', 2, 'line', none, 250);
  const { resolve } = setup([words, slowLines]);
  const started = Date.now();
  assert.equal(from(await resolve()), 'words');
  assert.ok(Date.now() - started < 200, 'a provider of lines cannot beat words');
});

test('equally fine lyrics go to the provider with priority', async () => {
  const first = new Fake('first', 1, 'line', found(candidate(LINES, 201_500)), 40);
  const second = new Fake('second', 2, 'line', found(candidate(LINES, 200_000)));
  assert.equal(from(await setup([second, first]).resolve()), 'first', 'priority comes after timing and before the score');
});

test('among one provider\'s candidates the best match wins, never the first', async () => {
  const takes = new Fake('takes', 1, 'line', found(candidate(LINES, 201_900), candidate('[00:02.00]The closer take', 200_100)));
  const resolution = await setup([takes]).resolve();
  assert.equal(resolution.status === 'found' ? resolution.document.lines[0]?.text : '', 'The closer take');
});

test('the answer says who gave it and what recording it was for', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES, 200_300, { album: 'An Album' })));
  const resolution = await setup([lines]).resolve();
  assert.deepEqual(resolution.status === 'found' ? resolution.document.source : undefined, {
    provider: 'lines', name: 'LINES', claim: { title: 'Song', artist: 'Someone', album: 'An Album', duration_ms: 200_300 },
    result_id: await fingerprint(candidate(LINES).document)
  });
});

test('none is only said when everybody who could answer said none', async () => {
  assert.deepEqual(await setup([new Fake('a', 1, 'line', none), new Fake('b', 2, 'word', none)]).resolve(), { status: 'none' });

  const mixed = await setup([new Fake('a', 1, 'line', none), new Fake('b', 2, 'word', failure('down'))]).resolve();
  assert.equal(mixed.status, 'failed', 'somebody who might have had them could not be asked');

  const wrongAndDown = await setup([new Fake('a', 1, 'word', found(candidate(WORDS, 260_000))), new Fake('b', 2, 'word', failure('down', 9_000))]).resolve();
  assert.deepEqual(wrongAndDown, { status: 'failed', error: 'b: down', retryAfterMs: 9_000 });
});

test('a provider that does not answer in time is a failure', async () => {
  const stuck = new Fake('stuck', 1, 'word', found(candidate(WORDS)), 2_000);
  const resolution = await setup([stuck]).resolve();
  assert.equal(resolution.status, 'failed');
  assert.match(resolution.status === 'failed' ? resolution.error : '', /did not answer in time/);
});

test('found and none are remembered; a failure is not', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const empty = new Fake('empty', 2, 'line', none);
  const one = setup([lines, empty]);
  await one.resolve();
  assert.equal(from(await one.resolve()), 'lines');
  assert.deepEqual([lines.calls, empty.calls], [1, 1], 'the second time comes from the cache');

  const failing = new Fake('failing', 1, 'line', failure('down', 1));
  const two = setup([failing]);
  await two.resolve();
  two.clock.ms += 1_000;
  await two.resolve();
  assert.equal(failing.calls, 2, 'a failure is asked again');
  assert.deepEqual(await two.cache.get(identityOf(track())), [], 'and left no row behind');
});

test('a provider that only had another song is remembered as none for this one', async () => {
  const wrong = new Fake('wrong', 1, 'word', found(candidate(WORDS, 260_000)));
  const { resolve, cache } = setup([wrong]);
  assert.deepEqual(await resolve(), { status: 'none' });
  await resolve();
  assert.equal(wrong.calls, 1);
  assert.equal((await cache.get(identityOf(track())))[0]?.found, undefined);
});

test('none is believed for a while, then asked again', async () => {
  const late = new Fake('late', 1, 'line', none);
  const { resolve, clock } = setup([late]);
  await resolve();
  clock.ms += (NONE_FOR_S - 60) * 1_000;
  await resolve();
  assert.equal(late.calls, 1);
  clock.ms += 120_000;
  late.answer = found(candidate(LINES));
  assert.equal(from(await resolve()), 'late', 'it has them now');
});

test('none for one length says nothing about another', async () => {
  const picky = new Fake('picky', 1, 'line', none);
  const { resolve } = setup([picky]);
  await resolve(track({ duration_ms: 200_000 }));
  await resolve(track({ duration_ms: 201_000 }));
  assert.equal(picky.calls, 2);
});

test('a provider that asks for a pause gets it, and the others still answer', async () => {
  const busy = new Fake('busy', 2, 'word', failure('429', 60_000));
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const { resolve, clock, resolver } = setup([busy, lines]);
  assert.equal(from(await resolve()), 'lines');
  assert.equal(from(await resolve(track({ title: 'Different Tune' }))), 'failed', 'lines only has the first song; the busy one is not asked');
  assert.equal(busy.calls, 1, 'it is left alone during its pause');
  assert.equal(resolver.health.pause('busy'), 60_000);
  clock.ms += 61_000;
  busy.answer = found(candidate(WORDS));
  assert.equal(from(await resolve()), 'busy', 'after the pause it is asked, and its words replace the cached lines');
});

test('a lesser result in the cache is improved when a finer provider comes back', async () => {
  const words = new Fake('words', 2, 'word', failure('down', 1_000));
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const { resolve, clock } = setup([words, lines]);
  assert.equal(from(await resolve()), 'lines');
  clock.ms += 2_000;
  words.answer = found(candidate(WORDS));
  assert.equal(from(await resolve()), 'words');
  assert.equal(lines.calls, 1, 'the provider that already answered is not asked again');
  assert.equal(from(await resolve()), 'words');
  assert.equal(words.calls, 2, 'and now both are settled');
});

test('a cached answer is judged again against the track asked about', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES, 200_000)));
  const { resolve } = setup([lines]);
  await resolve(track({ duration_ms: 200_000 }));
  lines.answer = none;
  // I keep the words for a nearby edition without serving its old timings.
  const nearby = await resolve(track({ duration_ms: 202_400 }));
  assert.equal(nearby.status === 'found' && nearby.document.timing, 'unsynced');
  assert.equal(lines.calls, 1);
});

test('old lyrics are still served while the provider is asked again', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const { resolve, clock } = setup([lines]);
  await resolve();
  clock.ms += (FOUND_FRESH_S + 1) * 1_000;
  lines.answer = failure('down');
  assert.equal(from(await resolve()), 'lines', 'what was known still answers');
  assert.equal(lines.calls, 2, 'it was asked again, behind the answer');
  lines.answer = found(candidate('[00:01.00]Corrected since'));
  clock.ms += 60_000;
  await resolve();
  const resolution = await resolve();
  assert.equal(resolution.status === 'found' ? resolution.document.lines[0]?.text : '', 'Corrected since', 'and what it says now replaces the old');
  assert.equal(lines.calls, 3);
});

test('lyrics timed less finely than asked for are not an answer', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const plain = new Fake('plain', 2, 'unsynced', found(candidate(PLAIN)));
  const { resolve } = setup([lines, plain]);
  assert.deepEqual(await resolve(track(), 'word'), { status: 'none' });
  assert.deepEqual([lines.calls, plain.calls], [0, 0], 'nobody who cannot reach it is asked');
  assert.equal(from(await resolve(track(), 'line')), 'lines');
});

test('a provider that is not set up is not part of the answer', async () => {
  const bare = new Fake('bare', 1, 'word', found(candidate(WORDS)));
  bare.isConfigured = false;
  assert.deepEqual(await setup([bare, new Fake('lines', 2, 'line', none)]).resolve(), { status: 'none' });
  assert.equal(bare.calls, 0);
});

test('a row from an older reader is read again from what the provider sent', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  lines.reader = raw => candidate(raw.replace('Line timed', 'Read again'));
  const clock = { ms: 1_700_000_000_000 };
  const old = new MemoryCache({ now: () => clock.ms, parserVersion: 0 });
  await old.putFound(identityOf(track()), 'lines', candidate(LINES));
  const rows = await old.get(identityOf(track()));
  const cache = new MemoryCache({ now: () => clock.ms });
  cache.get = async () => rows;
  const resolution = await new Resolver({ providers: [lines], cache, now: () => clock.ms }).resolve(track(), { minimumSync: 'unsynced' });
  assert.equal(resolution.status === 'found' ? resolution.document.lines[0]?.text : '', 'Read again');
  assert.equal(lines.calls, 0, 'nobody was asked');
});

test('a cache that fails is a cache that is empty', async () => {
  const lines = new Fake('lines', 1, 'line', found(candidate(LINES)));
  const cache = new MemoryCache();
  cache.get = async () => {
    throw new Error('the database is gone');
  };
  cache.putFound = async () => {
    throw new Error('the database is gone');
  };
  assert.equal(from(await new Resolver({ providers: [lines], cache }).resolve(track(), { minimumSync: 'unsynced' })), 'lines');
});

test('a negative result from the previous matcher does not hide newly acceptable lyrics', async () => {
  const old = new MemoryCache({ parserVersion: 0 });
  await old.putNone('words', identityOf(track()));
  const rows = await old.get(identityOf(track()));
  const cache = new MemoryCache();
  cache.get = async () => rows;
  const words = new Fake('words', 1, 'word', found(candidate(WORDS, 203_000)));
  const result = await new Resolver({ providers: [words], cache }).resolve(track(), { minimumSync: 'unsynced' });
  assert.equal(result.status === 'found' && result.document.timing, 'unsynced');
  assert.equal(words.calls, 1);
});

// The two real providers, with recorded answers.

const small = () => ({ title: 'Small Hours', artist: 'Example Artist', duration_ms: 7_200 });
const lrclibRecord = (more: Record<string, unknown>) =>
  reply(200, JSON.stringify({ trackName: 'Small Hours', artistName: 'Example Artist', albumName: 'Example Album', duration: 7, instrumental: false, hasWordSync: false, syncedLyrics: '[00:04.20]Stay until the morning\n[00:08.00]Placeholder words', ...more }));
const mxm = (name: string) => reply(200, fixture(`musixmatch/${name}.json`));

function real(lrclib: Routed, musixmatch: Routed) {
  return setup([new Lrclib(lrclib, { priority: 1 }), new Musixmatch(musixmatch, { priority: 2, apiKey: 'test-key-not-a-secret' })]);
}

test('LRCLIB by line and Musixmatch by word: the words win', async () => {
  const { resolve } = real(new Routed({ '/api/get': lrclibRecord({}) }), new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('richsync') }));
  const resolution = await resolve(small());
  assert.equal(from(resolution), 'musixmatch');
  assert.equal(resolution.status === 'found' ? resolution.document.timing : undefined, 'word');
  assert.equal(resolution.status === 'found' ? resolution.document.source?.name : undefined, 'Musixmatch');
});

test('Musixmatch failed and LRCLIB found: LRCLIB wins', async () => {
  const { resolve } = real(new Routed({ '/api/get': lrclibRecord({}) }), new Routed({ 'matcher.track.get': mxm('unauthorized') }));
  const resolution = await resolve(small());
  assert.equal(from(resolution), 'lrclib');
  assert.equal(resolution.status === 'found' ? resolution.document.timing : undefined, 'line');
});

test('Musixmatch with another track and LRCLIB with the right one: LRCLIB wins', async () => {
  const other = JSON.parse(fixture('musixmatch/matcher-found.json'));
  other.message.body.track.track_name = 'A Different Song Altogether';
  const { resolve } = real(new Routed({ '/api/get': lrclibRecord({}) }), new Routed({ 'matcher.track.get': reply(200, JSON.stringify(other)), 'track.richsync.get': mxm('richsync') }));
  assert.equal(from(await resolve(small())), 'lrclib');

  const longer = JSON.parse(fixture('musixmatch/richsync.json'));
  longer.message.body.richsync.richsync_length = 61;
  const second = real(new Routed({ '/api/get': lrclibRecord({}) }), new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': reply(200, JSON.stringify(longer)) }));
  assert.equal(from(await second.resolve(small())), 'lrclib', 'words timed for a minute-long take are another recording');
});

test('equally fine lyrics from both go to LRCLIB, which has priority', async () => {
  const { resolve } = real(
    new Routed({ '/api/get': lrclibRecord({ hasWordSync: true, lyricsfile: fixture('lrclib/word-synced.lyricsfile.yaml') }) }),
    new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('richsync') })
  );
  assert.equal(from(await resolve(small())), 'lrclib');
});

test('Musixmatch alone answers when LRCLIB has none', async () => {
  const { resolve } = real(new Routed({ '/api/search': reply(200, '[]') }), new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('richsync') }));
  assert.equal(from(await resolve(small())), 'musixmatch');
});
