// The same cases Chilpa's own LRC reader is held to: a provider's LRC must
// become the same document on both sides.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLrc, plainLyrics, time } from '../src/model/lrc.ts';
import { starts } from './helpers.ts';

test('the timestamps are read', () => {
  assert.equal(time('01:02'), 62_000);
  assert.equal(time('00:01.50'), 1_500, 'two digits are hundredths');
  assert.equal(time('00:01.500'), 1_500, 'three are thousandths');
  assert.equal(time('00:01.5'), 1_500, 'one is tenths');
  assert.equal(time('00:01:50'), 1_500, 'a colon before the fraction too');
  assert.equal(time('ti:Something'), undefined);
});

test('synced lyrics end up in order', () => {
  const l = parseLrc('[00:12.00]One\n[00:05.50]Zero\n');
  assert.equal(l.timing, 'line');
  assert.equal(l.lines[0]?.text, 'Zero');
  assert.deepEqual(starts(l), [5_500, 12_000]);
  assert.equal(l.lines[0]?.end_ms, undefined, 'nobody said when it ends');
});

test('a line with several stamps comes out several times', () => {
  const l = parseLrc('[00:10.00][01:10.00][02:10.00]Chorus\n');
  assert.deepEqual(starts(l), [10_000, 70_000, 130_000]);
  assert.ok(l.lines.every(x => x.text === 'Chorus'));
});

test('headers are not lyrics', () => {
  const l = parseLrc('[ti:A song]\n[ar:Someone]\n[al:An album]\n[length: 03:45]\n[00:01.00]Here it goes\n');
  assert.equal(l.title, 'A song');
  assert.equal(l.artist, 'Someone');
  assert.equal(l.duration_ms, 225_000);
  assert.equal(l.lines.length, 1, 'only the stamped line');
  assert.equal(l.lines[0]?.text, 'Here it goes');
});

test('the offset shifts the whole lyric', () => {
  const l = parseLrc('[offset:+500]\n[00:10.00]<00:10.00>Late <00:10.40>words\n');
  assert.equal(l.lines[0]?.start_ms, 9_500, 'half a second earlier');
  assert.equal(l.lines[0]?.segments?.[1]?.start_ms, 9_900, 'and the words with it');
  assert.equal(parseLrc('[offset:99000]\n[00:10.00]Late\n').lines[0]?.start_ms, 0, 'never below zero');
});

test('text without stamps is still lyrics', () => {
  const l = parseLrc('First\n\nSecond\n');
  assert.equal(l.timing, 'unsynced');
  assert.equal(l.lines.length, 2, 'and empty lines do not count');
  assert.equal(l.lines[1]?.text, 'Second');
  assert.equal(l.lines[1]?.start_ms, undefined);
});

test('a stamp without words ends the voice', () => {
  const l = parseLrc('[00:01.00]Something\n[00:05.00]\n[00:09.00]More\n');
  assert.equal(l.lines.length, 2, 'the silence is not a line');
  assert.equal(l.lines[0]?.end_ms, 5_000, 'it closes the line before it');
  assert.equal(l.lines[1]?.end_ms, undefined);
});

test('enhanced stamps time each word', () => {
  const l = parseLrc('[00:12.00]<00:12.00>Stay <00:12.60>until <00:13.20>morning<00:14.00>\n');
  assert.equal(l.timing, 'word');
  const line = l.lines[0]!;
  assert.equal(line.text, 'Stay until morning', 'the stamps never reach the screen');
  assert.deepEqual(line.segments?.map(s => [s.start_ms, s.end_ms]), [[12_000, undefined], [12_600, undefined], [13_200, 14_000]]);
  assert.equal(line.end_ms, 14_000, 'the last stamp ends the line');
  assert.equal(line.segments?.[0]?.space_after, true);
  assert.equal(line.segments?.[2]?.space_after, false);
});

test('the first word may go without a stamp', () => {
  const s = parseLrc('[00:20.00]Hello <00:20.50>there\n').lines[0]?.segments;
  assert.deepEqual([s?.[0]?.text, s?.[0]?.start_ms], ['Hello', 20_000], 'it starts with its line');
  assert.deepEqual([s?.[1]?.text, s?.[1]?.start_ms], ['there', 20_500]);
});

test('a word split by stamps stays one word', () => {
  const l = parseLrc('[00:01.00]<00:01.00>Hel<00:01.20>lo <00:01.50>you\n');
  assert.equal(l.lines[0]?.text, 'Hello you');
  assert.equal(l.lines[0]?.segments?.[0]?.space_after, false, 'the syllable continues');
  assert.equal(l.timing, 'syllable');
});

test('a repeated line moves its words along', () => {
  const l = parseLrc('[00:10.00][01:10.00]<00:10.00>Na <00:10.50>na\n');
  assert.equal(l.lines[1]?.segments?.[1]?.start_ms, 70_500, 'the second time is a minute later');
});

test('unsynced lines lose their word stamps too', () => {
  assert.equal(parseLrc('<00:01.00>Only <00:01.50>words\n').lines[0]?.text, 'Only words');
});

test('text said to be plain is believed to be plain', () => {
  const l = plainLyrics('Hi\n[00:01.00]not a stamp');
  assert.equal(l.timing, 'unsynced');
  assert.equal(l.lines.length, 2);
});
