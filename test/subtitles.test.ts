import assert from 'node:assert/strict';
import test from 'node:test';
import { subtitles } from '../src/model/subtitles.ts';
import { candidate } from '../src/providers/lrclib/index.ts';

const SRT = '1\n00:00:04,560 --> 00:00:08,170\nPlaceholder first line\n\n2\n00:00:08,665 --> 00:00:12,262\nPlaceholder second\nline in two rows\n\n3\n00:01:02,918 --> 00:01:06,180\n<i>Placeholder</i> {\\an8}third line\n';

test('a subtitle file is lyrics timed by line, with every end stated', () => {
  const doc = subtitles(SRT)!;
  assert.equal(doc.timing, 'line');
  assert.deepEqual(doc.lines, [
    { start_ms: 4_560, end_ms: 8_170, text: 'Placeholder first line' },
    { start_ms: 8_665, end_ms: 12_262, text: 'Placeholder second line in two rows' },
    { start_ms: 62_918, end_ms: 66_180, text: 'Placeholder third line' }
  ], 'no counters, no arrows, no markup');
});

test('cues written without the blank line, or the WebVTT way, are read too', () => {
  const tight = subtitles('1\r\n00:00:01,000 --> 00:00:02,000\r\nOne\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nTwo\r\n')!;
  assert.deepEqual(tight.lines.map(l => l.text), ['One', 'Two'], 'the next counter is not a word');
  const vtt = subtitles('WEBVTT\n\n00:01.500 --> 00:02.500\nOne\n\n00:03.000 --> 00:04.250 align:start\nTwo\n')!;
  assert.deepEqual(vtt.lines.map(l => [l.start_ms, l.end_ms]), [[1_500, 2_500], [3_000, 4_250]]);
});

test('lyrics that are not a subtitle file are left to whoever reads lyrics', () => {
  assert.equal(subtitles('Just words\nand more words\n'), undefined);
  assert.equal(subtitles('I waited from 00:00:04,560 --> 00:00:08,170 for you\n'), undefined, 'the times must open the row');
  assert.equal(subtitles('1\n00:00:04,560 --> 00:00:08,170\nOnly one cue\n'), undefined, 'one cue is a coincidence');
});

test('a record whose synced lyrics are a subtitle file comes out timed', () => {
  const one = candidate({ trackName: 'A Song', artistName: 'Someone', duration: 229, hasWordSync: false, syncedLyrics: SRT, plainLyrics: 'Placeholder first line\nPlaceholder second line in two rows' });
  assert.equal(one?.document.timing, 'line', 'the times are in it, only not written as LRC');
  assert.deepEqual([one?.document.lines[0]?.start_ms, one?.document.lines[0]?.end_ms], [4_560, 8_170]);
  assert.equal(one?.document.lines.length, 3);
});

test('synced lyrics with no time in them give way to the plain text', () => {
  const one = candidate({ trackName: 'A Song', artistName: 'Someone', syncedLyrics: 'Chorus x2\n(repeat)', plainLyrics: 'The words\nas they are sung' });
  assert.deepEqual(one?.document.lines.map(l => l.text), ['The words', 'as they are sung']);
});

test('a record whose plain lyrics are a subtitle file comes out timed', () => {
  const one = candidate({ trackName: 'A Song', artistName: 'Someone', duration: 229, instrumental: false, hasWordSync: false, syncedLyrics: null, plainLyrics: SRT });
  assert.equal(one?.document.timing, 'line');
  assert.equal(one?.document.lines[0]?.text, 'Placeholder first line');
  const synced = candidate({ trackName: 'A Song', artistName: 'Someone', duration: 229, syncedLyrics: '[00:01.00]From the LRC', plainLyrics: SRT });
  assert.equal(synced?.document.lines[0]?.text, 'From the LRC', 'its own synced lyrics still come first');
});
