// What the LRCLIB plugin was held to, now held by the provider that
// replaces it: same requests, same fixtures, same answers.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Track } from '../src/matching/judge.ts';
import { Lrclib, MAX_CANDIDATES, candidate } from '../src/providers/lrclib/index.ts';
import { lyricsfile } from '../src/providers/lrclib/lyricsfile.ts';
import { Recorded, fixture, reply } from './helpers.ts';

const wasted = (): Track => ({ title: 'Wasted Years', artist: 'Iron Maiden', album: 'Somewhere in Time', duration_ms: 306_834 });
const signal = () => new AbortController().signal;

test('an exact hit is one request', async () => {
  const http = new Recorded([reply(200, fixture('lrclib/get-line-synced.json'))]);
  const answer = await new Lrclib(http).lookup(wasted(), signal());
  assert.equal(answer.status, 'found');
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.equal(one?.document.timing, 'line');
  assert.equal(one?.claim.duration_ms, 307_000);
  assert.equal(http.asked.length, 1);
  assert.equal(http.asked[0]?.pathname, '/api/get');
  assert.equal(http.asked[0]?.searchParams.get('duration'), '307', 'the length goes in seconds');
  assert.equal(http.asked[0]?.searchParams.get('album_name'), 'Somewhere in Time');
});

test('a miss searches and sends the closest lengths first', async () => {
  const http = new Recorded([reply(404, '{"statusCode":404}'), reply(200, fixture('lrclib/search-many-takes.json'))]);
  const answer = await new Lrclib(http).lookup(wasted(), signal());
  assert.equal(answer.status, 'found');
  const lengths = answer.status === 'found' ? answer.candidates.map(c => c.claim.duration_ms ?? 0) : [];
  assert.equal(lengths.length, MAX_CANDIDATES, 'not all twenty');
  assert.equal(lengths[0], 307_000, 'the closest take first');
  assert.ok(lengths.every(l => Math.abs(l - 306_834) < 10_000));
  assert.equal(http.asked[1]?.pathname, '/api/search');
});

test('nothing anywhere is none', async () => {
  const http = new Recorded([reply(404, '{}'), reply(200, '[]')]);
  assert.deepEqual(await new Lrclib(http).lookup(wasted(), signal()), { status: 'none' });
});

test('a search with the names as written is followed by the barest ones', async () => {
  const http = new Recorded([reply(404, '{}'), reply(200, '[]'), reply(200, '[]')]);
  await new Lrclib(http).lookup({ title: 'Song (Remastered)', artist: 'Someone feat. Other' }, signal());
  assert.deepEqual(http.asked.map(u => [u.searchParams.get('track_name'), u.searchParams.get('artist_name')]), [
    ['Song (Remastered)', 'Someone feat. Other'],
    ['Song (Remastered)', 'Someone feat. Other'],
    ['Song', 'Someone']
  ]);
});

test('a busy server is a failure with its wait', async () => {
  const http = new Recorded([reply(503, fixture('lrclib/busy-503.json'), 2_000)]);
  assert.deepEqual(await new Lrclib(http).lookup(wasted(), signal()), { status: 'failed', error: 'LRCLIB is busy (503)', retryAfterMs: 2_000 });
});

test('a wait without a number is one second and a long one is capped', async () => {
  const short = await new Lrclib(new Recorded([reply(429, 'slow down')])).lookup(wasted(), signal());
  assert.equal(short.status === 'failed' ? short.retryAfterMs : undefined, 1_000);
  const long = await new Lrclib(new Recorded([reply(429, '', 86_400_000)])).lookup(wasted(), signal());
  assert.equal(long.status === 'failed' ? long.retryAfterMs : undefined, 3_600_000);
});

test('an answer that cannot be read, or a network that fails, is a failure and not none', async () => {
  const unread = await new Lrclib(new Recorded([reply(200, '<html>')])).lookup(wasted(), signal());
  assert.equal(unread.status, 'failed');
  const down = await new Lrclib(new Recorded([new Error('offline')])).lookup(wasted(), signal());
  assert.deepEqual(down, { status: 'failed', error: 'offline' });
  const odd = await new Lrclib(new Recorded([reply(500, '')])).lookup(wasted(), signal());
  assert.equal(odd.status, 'failed');
});

test('it says who it is', async () => {
  let agent = '';
  await new Lrclib({ get: async (_, headers) => ((agent = headers['User-Agent'] ?? ''), reply(404, '{}')) }).lookup({ title: 'a', artist: 'b' }, signal());
  assert.match(agent, /^Chilpa-Lyrics\/\d+\.\d+\.\d+ \(https:\/\/chilpa\.app\)$/);
});

test('word timing comes from the Lyricsfile', () => {
  const one = candidate({
    trackName: 'Small Hours', artistName: 'Example Artist', duration: 7.0, hasWordSync: true,
    syncedLyrics: '[00:04.20]Stay until the morning', lyricsfile: fixture('lrclib/word-synced.lyricsfile.yaml')
  });
  assert.equal(one?.document.timing, 'word');
  assert.equal(one?.document.lines[0]?.segments?.[3]?.text, 'morning');
});

test('a Lyricsfile that cannot be read falls back on the LRC', () => {
  const one = candidate({ trackName: 'a', artistName: 'b', hasWordSync: true, syncedLyrics: '[00:04.20]Stay', lyricsfile: "version: '2.0'\nlines: []\n" });
  assert.equal(one?.document.timing, 'line');
});

test('an instrumental or an empty record is not a candidate', () => {
  assert.equal(candidate({ instrumental: true, plainLyrics: 'x' }), undefined);
  assert.equal(candidate({ plainLyrics: '  ', syncedLyrics: null }), undefined);
});

test('without a title or an artist nobody is asked', async () => {
  const http = new Recorded([]);
  assert.deepEqual(await new Lrclib(http).lookup({ title: 'x', artist: ' ' }, signal()), { status: 'none' });
  assert.equal(http.asked.length, 0);
});

test('what was kept can be read again', async () => {
  const provider = new Lrclib(new Recorded([reply(200, fixture('lrclib/get-line-synced.json'))]));
  const answer = await provider.lookup(wasted(), signal());
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.deepEqual(provider.read(one?.raw ?? ''), one);
  assert.equal(provider.read('not json'), undefined);
});

test('words keep their times and lose their spaces', () => {
  const doc = lyricsfile(fixture('lrclib/word-synced.lyricsfile.yaml'))!;
  const line = doc.lines[0]!;
  assert.equal(line.text, 'Stay until the morning');
  assert.equal(line.end_ms, 6_800);
  assert.deepEqual(line.segments?.map(s => [s.text, s.start_ms, s.space_after]), [['Stay', 4_200, true], ['until', 4_800, true], ['the', 5_400, true], ['morning', 5_750, false]]);
  assert.equal(doc.language, 'en');
});

test('overlapping voices stay overlapping', () => {
  const lines = lyricsfile(fixture('lrclib/overlapping-vocals.lyricsfile.yaml'))!.lines;
  assert.equal(lines.length, 2);
  assert.deepEqual([lines[0]?.end_ms, lines[1]?.start_ms], [15_000, 12_500]);
});

test('an instrumental has no document', () => {
  assert.equal(lyricsfile(fixture('lrclib/instrumental.lyricsfile.yaml')), undefined);
});

test('the records of LRCLIB are read and their silences are not lines', () => {
  const record = JSON.parse(fixture('lrclib/get-line-synced.json'));
  const doc = lyricsfile(record.lyricsfile)!;
  assert.equal(doc.lines[1]?.text, 'Placeholder line 2');
  assert.equal(doc.lines[2]?.text, 'Placeholder line 3', 'the empty line is gone');
  assert.equal(doc.lines[1]?.end_ms, 18_740, 'the silence starts where the line before it ends');
  assert.equal(doc.duration_ms, 306_834);
});

test('another version is not guessed at', () => {
  assert.equal(lyricsfile("version: '2.0'\nmetadata: {title: a, artist: b}\nlines: [{text: x, start_ms: 1}]\n"), undefined);
  assert.equal(lyricsfile('not: [valid'), undefined);
});
