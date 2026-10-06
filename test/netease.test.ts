import assert from 'node:assert/strict';
import test from 'node:test';
import type { Track } from '../src/matching/judge.ts';
import type { Http, Reply } from '../src/providers/http.ts';
import { MAX_SONGS, Netease } from '../src/providers/netease/index.ts';
import { creditsOf, withoutCredits, yrc } from '../src/providers/netease/yrc.ts';
import { fixture, reply } from './helpers.ts';

const small = (): Track => ({ title: 'Small Hours', artist: 'Example Artist', album: 'Example Album', duration_ms: 7_400 });
const signal = () => new AbortController().signal;
const recorded = (name: string) => reply(200, fixture(`netease/${name}.json`));

/** Answers the search with one reply and each song's lyrics with its own. */
class Recorded implements Http {
  readonly asked: URL[] = [];
  private readonly searches: Array<Reply | Error>;
  private readonly lyrics: Record<string, Reply | Error>;

  constructor(searches: Array<Reply | Error>, lyrics: Record<string, Reply | Error> = {}) {
    this.searches = [...searches];
    this.lyrics = lyrics;
  }

  async get(url: string): Promise<Reply> {
    const asked = new URL(url);
    this.asked.push(asked);
    const next = asked.pathname === '/api/search/get' ? this.searches.shift() : this.lyrics[asked.searchParams.get('id') ?? ''] ?? this.lyrics['*'];
    if (!next) {
      throw new Error('nothing more was recorded');
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }
}

test('lyrics by word keep every word, and punctuation stays with its word', () => {
  const doc = yrc(JSON.parse(fixture('netease/lyric-words.json')).yrc.lyric)!;
  assert.equal(doc.timing, 'syllable', 'the second line splits a word');
  const first = doc.lines[0]!;
  assert.equal(first.text, 'Stay until the morning,');
  assert.deepEqual([first.start_ms, first.end_ms], [3_740, 6_800]);
  assert.deepEqual(
    first.segments?.map(s => [s.text, s.start_ms, s.end_ms, s.space_after]),
    [['Stay', 3_740, 4_340, true], ['until', 4_340, 4_840, true], ['the', 4_840, 5_190, true], ['morning,', 5_190, 6_800, false]]
  );
  assert.equal(doc.lines[1]?.text, 'Placeholder words');
  assert.deepEqual(doc.credits, [{ name: 'First Writer', role: 'lyricist' }, { name: 'Second Writer', role: 'lyricist' }, { name: 'A Composer', role: 'composer' }]);
  assert.equal(yrc('[by:nobody]\nno stamps here\n'), undefined);
});

test('a space left out after a clause does not make syllables', () => {
  const doc = yrc('[1000,3000](1000,500,0)Stand (1500,400,0)up(1900,100,0).(2000,100,0).(2100,100,0).(2200,400,0)make (2600,1400,0)it\n')!;
  assert.equal(doc.timing, 'word');
  assert.equal(doc.lines[0]?.text, 'Stand up... make it');
  assert.deepEqual(doc.lines[0]?.segments?.map(s => [s.text, s.end_ms]), [['Stand', 1_500], ['up...', 2_200], ['make', 2_600], ['it', 4_000]]);
  assert.equal(yrc('[1000,900](1000,300,0)占(1300,300,0)，(1600,300,0)符\n')?.lines[0]?.text, '占，符', 'a script written without spaces gains none');
});

test('characters written without spaces are words', () => {
  const doc = yrc(JSON.parse(fixture('netease/lyric-cjk-words.json')).yrc.lyric)!;
  assert.equal(doc.timing, 'word');
  assert.equal(doc.lines[0]?.text, '占位符');
  assert.equal(doc.lines[0]?.segments?.length, 3);
});

test('credits stamped like sung lines are credits too', () => {
  const doc = yrc([
    '[0,1000](0,300,0)作词(300,100,0) : (400,600,0)First Writer/Second Writer',
    '[1000,1000](1000,300,0)作曲(1300,100,0) : (1400,600,0)A Composer',
    '[2000,500](2000,250,0)编曲(2250,50,0) : (2300,200,0)An Arranger',
    '[4200,2600](4200,600,0)Stay (4800,600,0)until (5400,350,0)the (5750,1050,0)morning'
  ].join('\n'))!;
  assert.deepEqual(doc.lines.map(l => l.text), ['Stay until the morning'], 'only what is sung is a line');
  assert.deepEqual(doc.credits, [
    { name: 'First Writer', role: 'lyricist' }, { name: 'Second Writer', role: 'lyricist' }, { name: 'A Composer', role: 'composer' }
  ]);
});

test('lines of credits are not lyrics', () => {
  assert.deepEqual(creditsOf(' 作词 : A/B'), [{ name: 'A', role: 'lyricist' }, { name: 'B', role: 'lyricist' }]);
  assert.deepEqual(creditsOf('编曲：Somebody'), [], 'nobody keeps the arranger, and it is still not a line sung');
  assert.equal(creditsOf('Stay: until the morning'), undefined, 'a colon alone does not make a credit');
  const { lrc, credits } = withoutCredits('[00:00.000] 作曲 : A Composer\n[00:04.20]Sung\n');
  assert.equal(lrc, '[00:04.20]Sung\n');
  assert.deepEqual(credits, [{ name: 'A Composer', role: 'composer' }]);
});

test('the search is followed by the lyrics of the closest lengths, at most three', async () => {
  const http = new Recorded([recorded('search')], { '*': recorded('lyric-line') });
  const answer = await new Netease(http).lookup(small(), signal());
  assert.equal(answer.status, 'found');
  const search = http.asked[0]!;
  assert.equal(search.pathname, '/api/search/get');
  assert.equal(search.searchParams.get('s'), 'Small Hours Example Artist');
  assert.deepEqual(http.asked.slice(1).map(u => u.searchParams.get('id')), ['102', '104', '103'], 'the closest in length first');
  assert.equal(http.asked.length, 1 + MAX_SONGS);
  const claims = answer.status === 'found' ? answer.candidates.map(c => c.claim) : [];
  assert.deepEqual(claims[0], { title: 'Small Hours', artist: 'Example Artist', album: 'Example Album', duration_ms: 7_200 });
  assert.equal(claims[2]?.artist, 'Example Artist, A Guest', 'every candidate says what it is, and none is chosen here');
});

test('lyrics by line come with their translation and romanization as layers', async () => {
  const http = new Recorded([recorded('search')], { '102': recorded('lyric-line'), '*': recorded('lyric-none') });
  const answer = await new Netease(http).lookup(small(), signal());
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.equal(answer.status === 'found' ? answer.candidates.length : 0, 1, 'songs without lyrics are not candidates');
  const doc = one!.document;
  assert.equal(doc.timing, 'line');
  assert.deepEqual(doc.lines.map(l => [l.start_ms, l.end_ms, l.text]), [[4_200, 6_800, 'Stay until the morning'], [8_000, undefined, 'Placeholder words']], 'the credits are not lines');
  assert.deepEqual(doc.credits, [{ name: 'First Writer', role: 'lyricist' }, { name: 'Second Writer', role: 'lyricist' }, { name: 'A Composer', role: 'composer' }]);
  assert.deepEqual(doc.layers, [
    { kind: 'translation', language: 'zh', provider: 'netease', lines: [{ line: 0, text: '占位符一' }, { line: 1, text: '占位符二' }] },
    { kind: 'romanization', language: 'und-Latn', provider: 'netease', lines: [{ line: 0, text: 'pureisuhoruda ichi' }, { line: 1, text: 'pureisuhoruda ni' }] }
  ]);
});

test('lyrics by word are preferred, with the translation timed like them', async () => {
  const http = new Recorded([recorded('search')], { '102': recorded('lyric-words'), '*': recorded('lyric-pure-music') });
  const answer = await new Netease(http).lookup(small(), signal());
  const doc = answer.status === 'found' ? answer.candidates[0]!.document : undefined;
  assert.equal(doc?.lines[0]?.segments?.length, 4);
  assert.deepEqual(doc?.layers?.[0]?.lines, [{ line: 0, text: '占位符一' }, { line: 1, text: '占位符二' }]);
});

test('songs with no words, no lyrics or lyrics nobody wrote are none', async () => {
  const http = new Recorded([recorded('search')], { '102': recorded('lyric-pure-music'), '104': recorded('lyric-none'), '103': recorded('lyric-uncollected') });
  assert.deepEqual(await new Netease(http).lookup(small(), signal()), { status: 'none' });
});

test('nothing found is none, after the barest names were tried too', async () => {
  const http = new Recorded([recorded('search-empty'), recorded('search-empty')]);
  assert.deepEqual(await new Netease(http).lookup({ title: 'Small Hours (Remastered)', artist: 'Example Artist feat. Other' }, signal()), { status: 'none' });
  assert.deepEqual(http.asked.map(u => u.searchParams.get('s')), ['Small Hours (Remastered) Example Artist feat. Other', 'Small Hours Example Artist']);
  const nobody = new Recorded([]);
  assert.deepEqual(await new Netease(nobody).lookup({ title: 'x', artist: ' ' }, signal()), { status: 'none' });
  assert.equal(nobody.asked.length, 0, 'without a title or an artist nobody is asked');
});

test('a refusal is a failure, never none', async () => {
  const refused = await new Netease(new Recorded([recorded('refused')])).lookup(small(), signal());
  assert.deepEqual(refused, { status: 'failed', error: 'NetEase refused the request (-460)' });

  const later = await new Netease(new Recorded([recorded('search')], { '*': recorded('refused') })).lookup(small(), signal());
  assert.equal(later.status, 'failed', 'refused at the lyrics, with no candidate in hand');

  const busy = await new Netease(new Recorded([reply(429, '', 30_000)])).lookup(small(), signal());
  assert.deepEqual(busy, { status: 'failed', error: 'NetEase is busy (429)', retryAfterMs: 30_000 });
  assert.equal((await new Netease(new Recorded([reply(502, '')])).lookup(small(), signal())).status, 'failed');
  assert.equal((await new Netease(new Recorded([reply(200, '<html>')])).lookup(small(), signal())).status, 'failed');
  assert.deepEqual(await new Netease(new Recorded([new Error('offline')])).lookup(small(), signal()), { status: 'failed', error: 'offline' });
});

test('one song refused does not lose the lyrics of another', async () => {
  const http = new Recorded([recorded('search')], { '102': recorded('refused'), '*': recorded('lyric-line') });
  const answer = await new Netease(http).lookup(small(), signal());
  assert.equal(answer.status === 'found' ? answer.candidates.length : 0, 2);
});

test('it says who it is, and nothing else', async () => {
  let sent: Record<string, string> = {};
  await new Netease({ get: async (_, headers) => ((sent = headers), recorded('search-empty')) }).lookup({ title: 'a', artist: 'b' }, signal());
  assert.match(sent['User-Agent'] ?? '', /^Chilpa-Lyrics\/\d+\.\d+\.\d+ \(https:\/\/chilpa\.app\)$/);
  assert.deepEqual(Object.keys(sent).sort(), ['Accept', 'User-Agent'], 'no cookie, no address, no signature');
});

test('what was kept can be read again', async () => {
  const provider = new Netease(new Recorded([recorded('search')], { '*': recorded('lyric-words') }));
  const answer = await provider.lookup(small(), signal());
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.deepEqual(provider.read(one?.raw ?? ''), one);
  assert.equal(provider.read('not json'), undefined);
  assert.equal(provider.read('{"song":{}}'), undefined);
});
