import assert from 'node:assert/strict';
import test from 'node:test';
import type { Track } from '../src/matching/judge.ts';
import { Musixmatch } from '../src/providers/musixmatch/index.ts';
import { richsync } from '../src/providers/musixmatch/richsync.ts';
import { Routed, fixture, reply } from './helpers.ts';

const KEY = 'test-key-not-a-secret';
const small = (): Track => ({ title: 'Small Hours', artist: 'Example Artist', album: 'Example Album', duration_ms: 7_200, isrc: 'QZES72500001' });
const signal = () => new AbortController().signal;
const mxm = (name: string) => reply(200, fixture(`musixmatch/${name}.json`));
const provider = (http: Routed) => new Musixmatch(http, { apiKey: KEY });

test('a richsync times every word', () => {
  const body = JSON.parse(fixture('musixmatch/richsync.json')).message.body.richsync.richsync_body;
  const doc = richsync(body)!;
  assert.equal(doc.timing, 'word');
  assert.equal(doc.lines.length, 2, 'the silence is not a line');
  const line = doc.lines[0]!;
  assert.equal(line.text, 'Stay until the morning');
  assert.deepEqual([line.start_ms, line.end_ms], [4_200, 6_800]);
  assert.deepEqual(
    line.segments?.map(s => [s.text, s.start_ms, s.end_ms, s.space_after]),
    [['Stay', 4_200, 4_700, true], ['until', 4_800, 5_300, true], ['the', 5_400, 5_700, true], ['morning', 5_750, 6_800, false]],
    'a word ends where the space after it begins, and the last with its line'
  );
  assert.equal(richsync('not json'), undefined);
  assert.equal(richsync('[]'), undefined);
});

test('the finest form a track has is the one fetched', async () => {
  const http = new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('richsync') });
  const answer = await provider(http).lookup(small(), signal());
  assert.equal(answer.status, 'found');
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.equal(one?.document.timing, 'word');
  assert.equal(one?.document.language, 'en');
  assert.deepEqual(one?.claim, { title: 'Small Hours', artist: 'Example Artist', album: 'Example Album', isrc: 'QZES72500001', duration_ms: 7_000 });
  assert.deepEqual(http.asked.map(u => u.pathname.split('/').at(-1)), ['matcher.track.get', 'track.richsync.get'], 'two requests');
  const [match, sync] = http.asked;
  assert.equal(match?.searchParams.get('track_isrc'), 'QZES72500001', 'the ISRC goes when it is known');
  assert.equal(match?.searchParams.get('q_track'), 'Small Hours');
  assert.equal(sync?.searchParams.get('commontrack_id'), '800001');
  assert.equal(sync?.searchParams.get('f_richsync_length'), '7', 'only a sync made for this length');
  assert.equal(sync?.searchParams.get('f_richsync_length_max_deviation'), '2');
});

test('without a richsync the subtitle is used, and without it the text', async () => {
  const lines = await provider(new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('not-found'), 'track.subtitle.get': mxm('subtitle') })).lookup(small(), signal());
  assert.equal(lines.status === 'found' ? lines.candidates[0]?.document.timing : undefined, 'line');
  assert.equal(lines.status === 'found' ? lines.candidates[0]?.document.lines[0]?.end_ms : undefined, 6_800, 'the empty stamp ends the voice');

  const text = await provider(new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.lyrics.get': mxm('lyrics') })).lookup(small(), signal());
  assert.equal(text.status === 'found' ? text.candidates[0]?.document.timing : undefined, 'unsynced');
  assert.equal(text.status === 'found' ? text.candidates[0]?.document.lines.length : undefined, 2);
});

test('a track it does not know is none', async () => {
  const http = new Routed({ 'matcher.track.get': mxm('matcher-not-found') });
  assert.deepEqual(await provider(http).lookup(small(), signal()), { status: 'none' });
  assert.equal(http.asked.length, 1);
});

test('a track with no form of lyrics left is none', async () => {
  const http = new Routed({ 'matcher.track.get': mxm('matcher-found') });
  assert.deepEqual(await provider(http).lookup(small(), signal()), { status: 'none' });
});

test('an excerpt is not the lyrics of the song', async () => {
  const http = new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.lyrics.get': mxm('lyrics-excerpt') });
  assert.deepEqual(await provider(http).lookup(small(), signal()), { status: 'none' });
});

test('a key that is not accepted is a failure with a pause, never none', async () => {
  const answer = await provider(new Routed({ 'matcher.track.get': mxm('unauthorized') })).lookup(small(), signal());
  assert.equal(answer.status, 'failed');
  assert.equal(answer.status === 'failed' ? answer.retryAfterMs : 0, 600_000);
  assert.match(answer.status === 'failed' ? answer.error : '', /401, renew/);

  const quota = await provider(new Routed({ 'matcher.track.get': mxm('quota') })).lookup(small(), signal());
  assert.equal(quota.status === 'failed' ? quota.retryAfterMs : 0, 3_600_000);
});

test('a form the plan does not include is skipped, and the next one is tried', async () => {
  const http = new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('forbidden'), 'track.subtitle.get': mxm('subtitle') });
  const answer = await provider(http).lookup(small(), signal());
  assert.equal(answer.status === 'found' ? answer.candidates[0]?.document.timing : undefined, 'line');
});

test('when every form is refused it is a failure, not none', async () => {
  const http = new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('forbidden'), 'track.subtitle.get': mxm('forbidden'), 'track.lyrics.get': mxm('forbidden') });
  assert.equal((await provider(http).lookup(small(), signal())).status, 'failed');
});

test('a busy or broken server is a failure', async () => {
  const busy = await provider(new Routed({ 'matcher.track.get': reply(429, '', 30_000) })).lookup(small(), signal());
  assert.deepEqual(busy, { status: 'failed', error: 'Musixmatch is busy (429)', retryAfterMs: 30_000 });
  const html = await provider(new Routed({ 'matcher.track.get': reply(200, '<html>') })).lookup(small(), signal());
  assert.equal(html.status, 'failed');
});

test('the key never appears in an error', async () => {
  const down = await provider(new Routed({ 'matcher.track.get': new Error(`fetch failed for https://api.musixmatch.com/?apikey=${KEY}`) })).lookup(small(), signal());
  assert.equal(down.status, 'failed');
  assert.ok(!JSON.stringify(down).includes(KEY));
});

test('without a key it is not configured, and asked anyway it fails', async () => {
  const bare = new Musixmatch(new Routed({}), {});
  assert.equal(bare.configured(), false);
  assert.equal((await bare.lookup(small(), signal())).status, 'failed');
});

test('what was kept can be read again', async () => {
  const p = provider(new Routed({ 'matcher.track.get': mxm('matcher-found'), 'track.richsync.get': mxm('richsync') }));
  const answer = await p.lookup(small(), signal());
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.deepEqual(p.read(one?.raw ?? ''), one);
  assert.ok(!(one?.raw ?? '').includes(KEY));
});
