// The same cases Chilpa's own model is held to.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA, finish } from '../src/model/document.ts';
import type { Document, Line, Segment } from '../src/model/document.ts';

const segment = (text: string, start: number, end: number | undefined, spaceAfter: boolean): Segment =>
  end === undefined ? { text, start_ms: start, space_after: spaceAfter } : { text, start_ms: start, end_ms: end, space_after: spaceAfter };
const doc = (lines: Line[], more: Partial<Document> = {}): Document => finish({ schema: SCHEMA, timing: 'unsynced', lines, ...more });

test('the timing is read from the lines', () => {
  assert.equal(doc([{ text: 'Hello' }]).timing, 'unsynced');
  assert.equal(doc([{ start_ms: 1_000, text: 'Hello' }]).timing, 'line');

  const words = doc([{ text: '', segments: [segment('Hello', 1_000, 1_500, true), segment('world', 1_500, undefined, false)] }]);
  assert.equal(words.timing, 'word');
  assert.equal(words.lines[0]?.text, 'Hello world', 'the text is rebuilt from the words');
  assert.equal(words.lines[0]?.start_ms, 1_000, 'a line starts with its first word');

  const syllables = doc([{ text: '', segments: [segment('Hel', 1_000, 1_200, false), segment('lo', 1_200, 1_500, true), segment('world', 1_500, 2_000, false)] }]);
  assert.equal(syllables.timing, 'syllable');
  assert.equal(syllables.lines[0]?.text, 'Hello world');
});

test('characters without spaces are words, not syllables', () => {
  const d = doc([{ text: '', segments: [segment('君', 0, 400, false), segment('の', 400, 800, false), segment('名前', 800, undefined, false)] }]);
  assert.equal(d.timing, 'word');
  assert.equal(d.lines[0]?.text, '君の名前');
});

test('a negative length is closed at the start', () => {
  const d = doc([{ start_ms: 5_000, end_ms: 4_000, text: '', segments: [segment('Back', 5_000, 4_500, false)] }]);
  assert.equal(d.lines[0]?.end_ms, 5_000);
  assert.equal(d.lines[0]?.segments?.[0]?.end_ms, 5_000);
});

test('every line at zero is unsynced lyrics', () => {
  const d = doc([{ start_ms: 0, text: 'One' }, { start_ms: 0, text: 'Two' }]);
  assert.equal(d.timing, 'unsynced');
  assert.ok(d.lines.every(l => l.start_ms === undefined));
  assert.deepEqual(d.lines.map(l => l.text), ['One', 'Two'], 'and the order is the one written');
});

test('backing vocals keep their own text', () => {
  const d = doc([{ text: '', segments: [segment('Stay', 1_000, 1_300, false), { ...segment('(oh)', 1_200, 1_400, false), background: true }] }]);
  assert.equal(d.lines[0]?.text, 'Stay');
  assert.equal(d.lines[0]?.background, '(oh)');
});

test('a layer cannot point past the lyrics', () => {
  const d = doc([{ start_ms: 0, text: 'One' }], {
    layers: [{ kind: 'translation', language: 'es', lines: [{ line: 0, text: 'Uno' }, { line: 7, text: 'Siete' }] }]
  });
  assert.equal(d.layers?.[0]?.lines.length, 1);
});

test('what is unknown is left out, not zero', () => {
  const d = doc([{ start_ms: 1_000, text: 'Hi' }]);
  assert.equal(JSON.stringify(d), '{"schema":1,"timing":"line","lines":[{"start_ms":1000,"text":"Hi"}]}');
});
