import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import type { Track } from '../src/matching/judge.ts';
import type { Http, Reply } from '../src/providers/http.ts';
import { Kugou, MAX_CANDIDATES } from '../src/providers/kugou/index.ts';
import { krc, unpack } from '../src/providers/kugou/krc.ts';
import { fixture, reply } from './helpers.ts';

const KEY = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69];

/** Packs text the way Kugou sends a KRC, so the reader is the one tested. */
function pack(text: string): string {
  const deflated = deflateSync(Buffer.from(text, 'utf8'));
  const out = Buffer.concat([Buffer.from('krc1'), Buffer.from(deflated.map((byte, i) => byte ^ (KEY[i % KEY.length] ?? 0)))]);
  return out.toString('base64');
}

const base64 = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').toString('base64');

const LANGUAGE = {
  content: [
    { lyricContent: [[''], [''], ['Translated one'], ['Translated two'], ['Translated three']], type: 1, language: 0 },
    { lyricContent: [[''], [''], ['Stay ', 'until ', 'the ', 'morning'], ['Placeholder ', 'words'], ['zhan ', 'wei ', 'fu']], type: 0, language: 0 }
  ],
  contentV2: [],
  version: 1
};

const WORDS = [
  '[ti:Small Hours]',
  '[ar:Example Artist]',
  '[al:Example Album]',
  '[by:]',
  '[offset:0]',
  `[language:${base64(LANGUAGE)}]`,
  '[0,4000]<0,1000,0>Small <1000,1000,0>Hours <2000,1000,0>- <3000,500,0>Example <3500,500,0>Artist',
  '[4000,200]<0,100,0>作词：<100,100,0>A Writer',
  '[4200,2600]<0,600,0>Stay <600,600,0>until <1200,350,0>the <1550,1050,0>morning',
  '[8000,2500]<0,900,0>Placeholder <1000,1500,0>words',
  '[12000,1500]<0,500,0>占<500,500,0>位<1000,500,0>符',
  ''
].join('\r\n');

const LINES = '[ti:Small Hours]\n[ar:Example Artist]\n[00:00.00]Small Hours - Example Artist\n[00:04.20]Stay until the morning\n[00:08.00]Placeholder words\n';

const small = (): Track => ({ title: 'Small Hours', artist: 'Example Artist', duration_ms: 7_200 });
const signal = () => new AbortController().signal;
const download = (content: string, fmt = 'krc') => reply(200, fixture('kugou/download.json').replace('@CONTENT@', content).replace('"fmt": "krc"', `"fmt": "${fmt}"`));

/** Answers by what was asked, and remembers it. */
function serve(answer: (url: URL) => Reply | Error): Http & { asked: URL[] } {
  const asked: URL[] = [];
  return {
    asked,
    async get(url) {
      const parsed = new URL(url);
      asked.push(parsed);
      const next = answer(parsed);
      if (next instanceof Error) {
        throw next;
      }
      return next;
    }
  };
}

const usual = () =>
  serve(url => (url.pathname === '/search' ? reply(200, fixture('kugou/search.json')) : download(url.searchParams.get('fmt') === 'krc' ? pack(WORDS) : '', url.searchParams.get('fmt') ?? '')));

test('a KRC as it comes on the wire is unpacked, and nothing else is', async () => {
  assert.equal(await unpack(pack('[0,100]<0,100,0>Hi')), '[0,100]<0,100,0>Hi');
  assert.equal(await unpack(base64('krc1 but not deflated')), undefined);
  assert.equal(await unpack(base64('[00:01.00]plain lrc')), undefined);
  assert.equal(await unpack('not base64 at all !!!'), undefined);
});

test('every word keeps its time, and a word says whether a space follows', () => {
  const doc = krc(WORDS)!;
  assert.equal(doc.lines.length, 5, 'the headings are still lines here; the provider takes them out');
  assert.equal(doc.title, 'Small Hours');
  const line = doc.lines[2]!;
  assert.equal(line.text, 'Stay until the morning');
  assert.deepEqual([line.start_ms, line.end_ms], [4_200, 6_800]);
  assert.deepEqual(
    line.segments?.map(s => [s.text, s.start_ms, s.end_ms, s.space_after]),
    [['Stay', 4_200, 4_800, true], ['until', 4_800, 5_400, true], ['the', 5_400, 5_750, true], ['morning', 5_750, 6_800, false]]
  );
  const unspaced = doc.lines[4]!;
  assert.equal(unspaced.text, '占位符', 'characters written without spaces stay together');
  assert.equal(unspaced.segments?.length, 3);
  assert.equal(krc('[ti:Nothing sung]\n'), undefined);
});

test('the best lyrics of the closest candidates are found, without their headings', async () => {
  const http = usual();
  const answer = await new Kugou(http).lookup(small(), signal());
  assert.equal(answer.status, 'found');
  const candidates = answer.status === 'found' ? answer.candidates : [];
  assert.equal(candidates.length, MAX_CANDIDATES);
  assert.deepEqual(candidates.map(c => c.claim.duration_ms), [7_100, 7_300, 9_000], 'the closest lengths, closest first');
  const one = candidates[0]!;
  assert.deepEqual(one.claim, { title: 'Small Hours', artist: 'Example Artist', duration_ms: 7_100 }, 'what it is comes from the search');
  assert.equal(one.document.timing, 'word');
  assert.deepEqual(one.document.lines.map(l => l.text), ['Stay until the morning', 'Placeholder words', '占位符'], 'the name of the song and its writers are not sung');
  assert.deepEqual(one.document.credits, [{ name: 'A Writer', role: 'lyricist' }]);

  const [search, first] = http.asked;
  assert.equal(search?.searchParams.get('keyword'), 'Example Artist - Small Hours');
  assert.equal(search?.searchParams.get('duration'), '7200');
  assert.equal(first?.pathname, '/download');
  assert.deepEqual([first?.searchParams.get('id'), first?.searchParams.get('accesskey'), first?.searchParams.get('fmt')], ['500000002', '000000000000000000000000000000A2', 'krc']);
  assert.equal(http.asked.length, 1 + MAX_CANDIDATES, 'the candidate a minute long is not downloaded');
});

test('a translation and a romanization sit on the lines they belong to', async () => {
  const answer = await new Kugou(usual()).lookup(small(), signal());
  const layers = answer.status === 'found' ? answer.candidates[0]?.document.layers : undefined;
  assert.deepEqual(layers, [
    { kind: 'translation', language: 'zh', lines: [{ line: 0, text: 'Translated one' }, { line: 1, text: 'Translated two' }, { line: 2, text: 'Translated three' }] },
    { kind: 'romanization', language: 'und-Latn', lines: [{ line: 0, text: 'Stay until the morning' }, { line: 1, text: 'Placeholder words' }, { line: 2, text: 'zhan wei fu' }] }
  ]);
});

test('a candidate with no KRC is read from its LRC', async () => {
  const http = serve(url => (url.pathname === '/search' ? reply(200, fixture('kugou/search.json')) : url.searchParams.get('fmt') === 'krc' ? download('') : download(base64(LINES), 'lrc')));
  const answer = await new Kugou(http).lookup(small(), signal());
  const one = answer.status === 'found' ? answer.candidates[0] : undefined;
  assert.equal(one?.document.timing, 'line');
  assert.deepEqual(one?.document.lines.map(l => l.text), ['Stay until the morning', 'Placeholder words']);
  assert.deepEqual(http.asked.slice(1, 3).map(u => u.searchParams.get('fmt')), ['krc', 'lrc']);
});

test('nothing listed is none, after the barest names were tried too', async () => {
  const http = serve(() => reply(200, fixture('kugou/search-empty.json')));
  assert.deepEqual(await new Kugou(http).lookup({ title: 'Song (Remastered)', artist: 'Someone feat. Other' }, signal()), { status: 'none' });
  assert.deepEqual(http.asked.map(u => u.searchParams.get('keyword')), ['Someone feat. Other - Song (Remastered)', 'Someone - Song']);
  assert.equal(http.asked[0]?.searchParams.has('duration'), false, 'an unknown length is not sent');
});

test('a refusal, a busy server and a dead network are failures, never none', async () => {
  const refused = await new Kugou(serve(() => reply(200, fixture('kugou/refused.json')))).lookup(small(), signal());
  assert.deepEqual(refused, { status: 'failed', error: 'Kugou refused the request (404)' });
  const busy = await new Kugou(serve(() => reply(503, '', 5_000))).lookup(small(), signal());
  assert.deepEqual(busy, { status: 'failed', error: 'Kugou is busy (503)', retryAfterMs: 5_000 });
  const broken = await new Kugou(serve(() => reply(500, ''))).lookup(small(), signal());
  assert.equal(broken.status, 'failed');
  const html = await new Kugou(serve(() => reply(200, '<html>'))).lookup(small(), signal());
  assert.equal(html.status, 'failed');
  const down = await new Kugou(serve(() => new Error('offline'))).lookup(small(), signal());
  assert.deepEqual(down, { status: 'failed', error: 'Kugou could not be reached: offline' });
});

test('lyrics that were listed and could not be fetched are a failure; one that could is found', async () => {
  const none = serve(url => (url.pathname === '/search' ? reply(200, fixture('kugou/search.json')) : reply(500, '')));
  assert.equal((await new Kugou(none).lookup(small(), signal())).status, 'failed');

  const some = serve(url => (url.pathname === '/search' ? reply(200, fixture('kugou/search.json')) : url.searchParams.get('id') === '500000004' ? download(pack(WORDS)) : reply(500, '')));
  const answer = await new Kugou(some).lookup(small(), signal());
  assert.deepEqual(answer.status === 'found' ? answer.candidates.map(c => c.claim.duration_ms) : [], [7_300]);
});

test('without a title or an artist nobody is asked, and it says who it is', async () => {
  const http = serve(() => reply(200, fixture('kugou/search-empty.json')));
  assert.deepEqual(await new Kugou(http).lookup({ title: 'x', artist: ' ' }, signal()), { status: 'none' });
  assert.equal(http.asked.length, 0);
  let agent = '';
  await new Kugou({ get: async (_, headers) => ((agent = headers['User-Agent'] ?? ''), reply(200, fixture('kugou/search-empty.json'))) }).lookup(small(), signal());
  assert.match(agent, /^Chilpa-Lyrics\/\d+\.\d+\.\d+ \(https:\/\/chilpa\.app\)$/);
});

test('what was kept can be read again', async () => {
  const provider = new Kugou(usual());
  const answer = await provider.lookup(small(), signal());
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.deepEqual(provider.read(one?.raw ?? ''), one);
  assert.equal(provider.read('not json'), undefined);
  assert.equal(provider.read('{"format":"krc"}'), undefined);
});
