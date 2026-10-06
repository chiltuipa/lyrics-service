// The same cases Chilpa's own TTML reader is held to: a TTML file must
// become the same document on both sides.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTtml, time } from '../src/model/ttml.ts';

const SYLLABLES = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word" xml:lang="en">
  <head>
    <metadata>
      <ttm:agent type="person" xml:id="v1"><ttm:name type="full">First Singer</ttm:name></ttm:agent>
      <ttm:agent type="group" xml:id="v2"/>
      <iTunesMetadata xmlns="http://music.apple.com/lyric-ttml-internal">
        <translations>
          <translation type="replacement" xml:lang="fr">
            <text for="L1">Bonjour le monde</text>
          </translation>
        </translations>
        <songwriters><songwriter>Some Writer</songwriter></songwriters>
      </iTunesMetadata>
    </metadata>
  </head>
  <body dur="3:34.000">
    <div begin="12.34" end="20.0" itunes:songPart="Verse">
      <p begin="12.34" end="15.02" itunes:key="L1" ttm:agent="v1"><span begin="12.34" end="12.9">Hel</span><span begin="12.9" end="13.3">lo</span> <span begin="13.3" end="15.02">world</span><span ttm:role="x-bg"><span begin="14.0" end="14.6">(oh)</span></span></p>
      <p begin="00:00:16.000" end="00:00:18.500" itunes:key="L2" ttm:agent="v2"><span begin="16s" end="17000ms">All</span> <span begin="17.0" end="18.5">together</span></p>
    </div>
  </body>
</tt>`;

test('syllables, words and voices are read', () => {
  const doc = parseTtml(SYLLABLES)!;
  assert.equal(doc.timing, 'syllable');
  assert.equal(doc.language, 'en');
  assert.equal(doc.duration_ms, 214_000);
  assert.equal(doc.lines.length, 2);

  const first = doc.lines[0]!;
  assert.equal(first.text, 'Hello world', 'two spans with nothing between are one word');
  assert.equal(first.background, '(oh)');
  assert.deepEqual([first.start_ms, first.end_ms], [12_340, 15_020]);
  assert.equal(first.section, 'Verse');
  assert.equal(first.agent, 0);
  assert.equal(doc.agents?.[0]?.name, 'First Singer');
  assert.equal(doc.agents?.[1]?.kind, 'group');

  const second = doc.lines[1]!;
  assert.equal(second.text, 'All together');
  assert.equal(second.segments?.[0]?.start_ms, 16_000, 'seconds with a unit');
  assert.equal(second.segments?.[0]?.end_ms, 17_000, 'milliseconds with a unit');
  assert.equal(second.start_ms, 16_000, 'clock time');
});

test('translations in the head land on their line', () => {
  const doc = parseTtml(SYLLABLES)!;
  const layer = doc.layers?.[0];
  assert.deepEqual([layer?.kind, layer?.language], ['translation', 'fr']);
  assert.equal(layer?.lines[0]?.line, 0);
  assert.equal(layer?.lines[0]?.text, 'Bonjour le monde');
  assert.equal(doc.credits?.[0]?.name, 'Some Writer');
});

test('line timing is read without spans', () => {
  const doc = parseTtml(`<tt xmlns="http://www.w3.org/ns/ttml"><body><div>
      <p begin="1.0" end="3.0">First line</p>
      <p begin="4.0" end="6.0">Second <br/>line</p>
  </div></body></tt>`)!;
  assert.equal(doc.timing, 'line');
  assert.equal(doc.lines[1]?.text, 'Second line');
});

test('a file without times is unsynced, not empty', () => {
  const doc = parseTtml('<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p>Only</p><p>words</p></div></body></tt>')!;
  assert.equal(doc.timing, 'unsynced');
  assert.deepEqual(doc.lines.map(l => l.text), ['Only', 'words']);
});

test('inline translations and romanizations become layers', () => {
  const doc = parseTtml(`<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata"><body><div>
      <p begin="1.0" end="2.0"><span begin="1.0" end="1.5">君</span><span begin="1.5" end="2.0">の</span><span ttm:role="x-translation" xml:lang="en">of you</span><span ttm:role="x-roman" xml:lang="ja-Latn">kimi no</span></p>
  </div></body></tt>`)!;
  assert.equal(doc.lines[0]?.text, '君の', 'the translation is not part of the line');
  assert.equal(doc.timing, 'word');
  assert.deepEqual(doc.layers?.map(l => [l.kind, l.language, l.lines[0]?.text]), [['translation', 'en', 'of you'], ['romanization', 'ja-Latn', 'kimi no']]);
});

test('what is not TTML is refused', () => {
  assert.equal(parseTtml('[00:01.00]LRC'), undefined);
  assert.equal(parseTtml('<html><body/></html>'), undefined);
  assert.equal(parseTtml('<tt><body><p>never closed</body></tt>'), undefined, 'XML that is not well formed is not guessed at');
});

test('time expressions', () => {
  assert.equal(time('12.5'), 12_500);
  assert.equal(time('1:02.5'), 62_500);
  assert.equal(time('01:00:00.000'), 3_600_000);
  assert.equal(time('250ms'), 250);
  assert.equal(time('-1'), undefined);
  assert.equal(time('abc'), undefined);
  assert.equal(time(''), undefined);
});

test('entities, CDATA and comments are text, not markup', () => {
  const doc = parseTtml(`<tt xmlns="http://www.w3.org/ns/ttml"><!-- a note --><body><div>
      <p begin="1.0">Rock &amp; roll &#233;t&#xE9; <![CDATA[<3]]></p>
      <p begin="2.0" title="a > b">Quoted</p>
  </div></body></tt>`)!;
  assert.equal(doc.lines[0]?.text, 'Rock & roll été <3');
  assert.equal(doc.lines[1]?.text, 'Quoted');
});
