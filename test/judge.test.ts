// The same cases Chilpa's own judge is held to.
import assert from 'node:assert/strict';
import test from 'node:test';
import { accepted, editDistance, fold, judge, similarity } from '../src/matching/judge.ts';
import type { Track } from '../src/matching/judge.ts';
import type { Claim } from '../src/model/document.ts';
import { parseLrc } from '../src/model/lrc.ts';

const track = (): Track => ({ title: 'Wasted Years', artist: 'Iron Maiden', album: 'Somewhere in Time', duration_ms: 306_000 });
const claim = (title: string, artist: string, durationMs: number): Claim => ({ title, artist, duration_ms: durationMs });
const timed = () => parseLrc('[00:10.00]From the coast of gold\n');

test('search metadata cannot hide a document naming another song', () => {
  const track: Track = { title: 'Dooby Dooby Wah', artist: 'Ritchie Valens', duration_ms: 113_000 };
  const claim: Claim = { ...track };
  const document = parseLrc('[ti:We Belong Together]\n[ar:Ritchie Valens]\n[00:01.00]A recorded line');
  assert.equal(judge(track, claim, document).kind, 'rejected');
  assert.equal(judge(track, claim, { ...document, timing: 'unsynced' }).kind, 'rejected');
  assert.equal(judge({ ...track, isrc: 'USAAA1234567' }, { ...claim, isrc: 'USAAA1234567' }, document).kind, 'rejected');
  assert.ok(accepted(judge(track, claim, { ...document, title: 'Dooby Dooby Wah (Remastered)' })));
});

test('edits are counted', () => {
  assert.equal(editDistance('kitten', 'sitting'), 3);
  assert.equal(editDistance('', 'abc'), 3);
  assert.equal(editDistance('résumé', 'resume'), 2);
  assert.ok(Math.abs(similarity('Wasted Years', 'Wasted Year') - (1 - 1 / 12)) < 1e-9);
});

test('folding ignores what does not make another song', () => {
  assert.equal(fold('Wasted Years (2015 Remaster)'), 'wasted years');
  assert.equal(fold('Wasted Years - Remastered 2015'), 'wasted years');
  assert.equal(fold('Naïve Résumé'), 'naive resume');
  assert.equal(fold('Song feat. Someone'), 'song');
  assert.equal(fold("Don't Stop"), 'don t stop');
});

test('the same song with the same length is accepted', () => {
  const v = judge(track(), claim('Wasted Years (2015 Remaster)', 'Iron Maiden', 306_400), timed());
  assert.ok(v.kind === 'likely' && v.score > 0.9, JSON.stringify(v));
});

test('timed lyrics for another length are another recording', () => {
  assert.equal(judge(track(), claim('Wasted Years', 'Iron Maiden', 309_000), timed()).kind, 'rejected', 'three seconds off is another edit');
  const plain = parseLrc('From the coast of gold\n');
  assert.ok(accepted(judge(track(), claim('Wasted Years', 'Iron Maiden', 309_000), plain)), 'the words are still right');
});

test('another title by the same band is rejected', () => {
  assert.equal(judge(track(), claim('Stranger in a Strange Land', 'Iron Maiden', 306_000), timed()).kind, 'rejected');
});

test('plain lyrics match the song independently of an edition length or album title', () => {
  const plain = parseLrc('The same words');
  assert.ok(accepted(judge(track(), { ...claim('Wasted Years', 'Iron Maiden', 311_000), album: 'Compilation' }, plain)));
});

test('the ISRC decides when both have one', () => {
  const t = { ...track(), isrc: 'GBAYE8500152' };
  assert.equal(judge(t, { ...claim('Wasted Years', 'Iron Maiden', 306_000), isrc: 'gbaye8500152' }, timed()).kind, 'exact');
  assert.equal(judge(t, { ...claim('Wasted Years', 'Iron Maiden', 306_000), isrc: 'GBAYE9999999' }, timed()).kind, 'rejected');
});

test('lyrics that outlast the track are rejected', () => {
  const long = parseLrc('[00:10.00]Start\n[05:30.00]Long after\n');
  assert.equal(judge(track(), claim('Wasted Years', 'Iron Maiden', 306_000), long).kind, 'rejected');
});

test('guests do not change the artist', () => {
  const t = { ...track(), artist: 'Someone', title: 'A Song' };
  assert.ok(accepted(judge(t, claim('A Song', 'Someone feat. Other', 306_000), timed())));
});

test('a candidate that does not say what it is is not trusted', () => {
  assert.equal(judge(track(), { duration_ms: 306_000 }, timed()).kind, 'rejected');
});
