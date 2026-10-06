import assert from 'node:assert/strict';
import test from 'node:test';
import { layerFromLrc, withLayer } from '../src/model/layers.ts';
import { parseLrc } from '../src/model/lrc.ts';
import { withoutClosingCredits } from '../src/providers/credits.ts';

const SUNG = '[00:01.00]First sung line\n[00:05.00]Second sung line\n';

test('a run of credits at the end is not lyrics', () => {
  const doc = parseLrc(`${SUNG}[00:09.00]Producers : A Producer / A Band\n[00:10.00]Lead & Backing Vocals : A Singer\n[00:11.00]Piano : A Singer\n[00:12.00]Electric Guitar : A Guitarist\n`);
  assert.deepEqual(withoutClosingCredits(doc).lines.map(l => l.text), ['First sung line', 'Second sung line']);
});

test('a closing note without a label goes with the run', () => {
  const doc = parseLrc(`${SUNG}[00:09.00]Drums : A Drummer\n[00:10.00]Vocals : A Singer\n[00:11.00]Recorded at A Studio, Another Studio\n[00:12.00]\u2117 A Label\n`);
  assert.deepEqual(withoutClosingCredits(doc).lines.map(l => l.text), ['First sung line', 'Second sung line']);
  assert.equal(withoutClosingCredits(parseLrc(`${SUNG}[00:09.00]Recorded my heart on tape\n`)).lines.length, 3, 'a sung line that only begins like one stays');
});

test('a single closing credit goes only when it names a job', () => {
  assert.equal(withoutClosingCredits(parseLrc(`${SUNG}[00:09.00]Mixed by: Somebody\n`)).lines.length, 2);
  assert.equal(withoutClosingCredits(parseLrc(`${SUNG}[00:09.00]She said: stay\n`)).lines.length, 3, 'a sung line may carry a colon');
  assert.equal(withoutClosingCredits(parseLrc(`${SUNG}[00:09.00]制作人 : 某人\n`)).lines.length, 2);
});

test('sung lines with colons are left alone', () => {
  const doc = parseLrc('[00:01.00]He said: go\n[00:05.00]She said: stay\n[00:09.00]They said: wait\n');
  assert.equal(withoutClosingCredits(doc).lines.length, 3, 'no job is named, and it is the whole song');
  const tail = parseLrc(`${SUNG}[00:09.00]He said: go\n[00:10.00]She said: stay\n`);
  assert.equal(withoutClosingCredits(tail).lines.length, 4);
});

test('credits in the middle stay: only the end is looked at', () => {
  const doc = parseLrc('[00:01.00]First\n[00:03.00]Piano : Somebody\n[00:05.00]Last sung line\n');
  assert.equal(withoutClosingCredits(doc).lines.length, 3);
});

test('a layer loses the lines that sat on the credits', () => {
  const doc = parseLrc(`${SUNG}[00:09.00]Producer : Somebody\n[00:10.00]Drums : Somebody Else\n`);
  const layered = withLayer(doc, layerFromLrc(doc, 'translation', 'zh', '[00:01.00]一\n[00:05.00]二\n[00:09.00]制作人\n[00:10.00]鼓\n'));
  const trimmed = withoutClosingCredits(layered);
  assert.equal(trimmed.lines.length, 2);
  assert.deepEqual(trimmed.layers?.[0]?.lines.map(l => l.line), [0, 1]);
});
