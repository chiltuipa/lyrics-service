import assert from 'node:assert/strict';
import test from 'node:test';
import { mendLetters, mended, mendedByWords } from '../src/model/letters.ts';
import type { Document, Line } from '../src/model/document.ts';
import { MemoryCache } from '../src/cache/memory.ts';
import { Resolver } from '../src/resolver/resolver.ts';
import { Fake, candidate, found, track } from './helpers.ts';

function words(...texts: string[]): Line {
  return {
    start_ms: 1000,
    text: texts.join(' '),
    segments: texts.map((text, i) => ({ text, start_ms: 1000 + i * 100, space_after: i < texts.length - 1 }))
  };
}

const document = (...lines: Line[]): Document => ({ schema: 1, timing: 'word', lines });
const plain = (...texts: string[]): Document => ({ schema: 1, timing: 'unsynced', lines: texts.map(text => ({ text })) });

test('a line gets back only the letters outside ASCII that it lost', () => {
  assert.equal(mended('Nichts war fr dich', 'Nichts war für dich'), 'Nichts war für dich');
  assert.equal(mended('Nichts war fr dich', ' Nichts  war für dich'), 'Nichts war für dich', 'spacing in theirs does not matter');
  assert.equal(mended('NICHTS WAR FR DICH', 'Nichts war für dich'), 'NICHTS WAR FüR DICH', 'our case stays');
  assert.equal(mended('Maana', 'Mañana'), 'Mañana');
  assert.equal(mended('Nichts war fr dich', 'Nichts war für mich'), undefined, 'another line');
  assert.equal(mended('Nichts war fur dich', 'Nichts war für dich'), undefined, 'a letter in its place is not a lost one');
  assert.equal(mended('Nichts war für dich', 'Nichts war für dich'), undefined, 'nothing to put back');
});

test('a line the same but for one word gets back the letters of the others', () => {
  assert.equal(mendedByWords('Nicht ist fr dich', 'Nichts ist für dich'), 'Nicht ist für dich', "Kugou's own slip stays");
  assert.equal(mendedByWords('Nicht war fr dich', 'Nichts ist für dich'), undefined, 'two words apart is another line');
  assert.equal(mendedByWords('fr dich', 'für mich'), undefined, 'too short to tell');
  const out = mendLetters(document(words('Nicht', 'ist', 'fr', 'dich')), [plain('Nichts ist für dich')]);
  assert.deepEqual(out.lines[0]!.segments!.map(s => s.text), ['Nicht', 'ist', 'für', 'dich']);
});

test('the words of a mended line get their letters, timings untouched', () => {
  const ours = document(words('Nichts', 'war', 'fr', 'dich'), words('Gem', 't'), words('Caf'), words('Er', 'nimmt'));
  ours.lines[1]!.segments![0]!.space_after = false;
  ours.lines[1]!.text = 'Gemt';
  const theirs = plain('Nichts war für dich', 'Gemüt', 'Café');
  const out = mendLetters(ours, [theirs]);
  assert.deepEqual(out.lines.map(line => line.text), ['Nichts war für dich', 'Gemüt', 'Café', 'Er nimmt']);
  assert.deepEqual(out.lines[0]!.segments!.map(s => s.text), ['Nichts', 'war', 'für', 'dich']);
  assert.deepEqual(out.lines[0]!.segments!.map(s => s.start_ms), [1000, 1100, 1200, 1300]);
  assert.deepEqual(out.lines[1]!.segments!.map(s => s.text), ['Gem', 'üt'], 'a letter lost between two pieces of a word goes to the next');
  assert.deepEqual(out.lines[2]!.segments!.map(s => s.text), ['Café'], 'and one lost at the end of a word to that word');
  assert.equal(out.lines[3], ours.lines[3], 'a line nobody has with more letters stays as it came');
  assert.equal(ours.lines[0]!.text, 'Nichts war fr dich', 'the provider document stays intact');
});

test('nothing to mend from leaves the document as it is', () => {
  const ours = document(words('Hola'));
  assert.equal(mendLetters(ours, [plain('Hola')]), ours);
  assert.equal(mendLetters(ours, []), ours);
  const han = document(words('你好'));
  assert.equal(mendLetters(han, [plain('你好')]), han, 'a script outside Latin has nothing to lose');
});

test('a winner that drops letters waits for another text and gets them back from it', async () => {
  const dropper = Object.assign(new Fake('kugou', 6, 'word',
    found(candidate('[00:01.00]<00:01.00>Nichts <00:01.40>war <00:01.80>fr <00:02.20>dich'))), { dropsLetters: true });
  const lines = new Fake('lrclib', 1, 'line', found(candidate('[00:01.00]Nichts war für dich')), 100);
  const now = () => 1_700_000_000_000;
  const resolver = new Resolver({ providers: [dropper, lines], cache: new MemoryCache({ now }), now, providerTimeoutMs: 300, deadlineMs: 500 });
  const writes: Array<Promise<unknown>> = [];
  const resolution = await resolver.resolve(track(), { minimumSync: 'unsynced' }, work => writes.push(work));
  await Promise.all(writes);
  assert.equal(resolution.status, 'found');
  if (resolution.status !== 'found') return;
  assert.equal(resolution.document.source?.provider, 'kugou', 'the words still win');
  assert.equal(resolution.document.timing, 'word');
  assert.equal(resolution.document.lines[0]?.text, 'Nichts war für dich');
  assert.deepEqual(resolution.document.lines[0]?.segments?.map(s => s.text), ['Nichts', 'war', 'für', 'dich']);

  // From the cache, the next time, without asking again.
  const again = await resolver.resolve(track(), { minimumSync: 'unsynced' });
  assert.equal(again.status === 'found' && again.document.lines[0]?.text, 'Nichts war für dich');
  assert.equal(lines.calls, 1);
});
