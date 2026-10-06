import assert from 'node:assert/strict';
import test from 'node:test';
import { layerFromLrc, withLayer } from '../src/model/layers.ts';
import { parseLrc } from '../src/model/lrc.ts';

test('a translation sits on the lines with the same stamps', () => {
  const doc = parseLrc('[00:05.00]Second\n[00:01.00]First\n[00:09.00]Third\n');
  const layer = layerFromLrc(doc, 'translation', 'es', '[00:01.02]Primera\n[00:05.00]Segunda\n[00:30.00]Sin dueño\n[00:09.00]\n');
  assert.deepEqual(layer, { kind: 'translation', language: 'es', lines: [{ line: 0, text: 'Primera' }, { line: 1, text: 'Segunda' }] });
  assert.equal(withLayer(doc, layer).layers?.length, 1);
  assert.equal(withLayer(doc, undefined), doc);
});

test('a layer with nothing to sit on is no layer', () => {
  const doc = parseLrc('[00:01.00]First\n');
  assert.equal(layerFromLrc(doc, 'romanization', 'ja-Latn', '[00:40.00]Elsewhere\n'), undefined);
  assert.equal(layerFromLrc(doc, 'translation', 'es', 'No stamps here\n'), undefined);
});

test('two lines of a layer do not land on the same line', () => {
  const doc = parseLrc('[00:01.00]First\n[00:01.02]Second\n');
  const layer = layerFromLrc(doc, 'translation', 'es', '[00:01.00]Uno\n[00:01.02]Dos\n', 'somewhere');
  assert.deepEqual(layer?.lines, [{ line: 0, text: 'Uno' }, { line: 1, text: 'Dos' }]);
  assert.equal(layer?.provider, 'somewhere');
});
