import assert from 'node:assert/strict';
import test from 'node:test';
import type { Track } from '../src/matching/judge.ts';
import type { Http, Reply } from '../src/providers/http.ts';
import { MAX_CANDIDATES, QQMusic } from '../src/providers/qq/index.ts';
import { fixture, reply } from './helpers.ts';

const small = (): Track => ({ title: 'Small Hours', artist: 'Example Artist', duration_ms: 7_200 });
const signal = () => new AbortController().signal;
const qq = (name: string) => reply(200, fixture(`qq/${name}.json`));

/** Answers by what was asked, and remembers it with its headers. */
function serve(answer: (url: URL) => Reply | Error): Http & { asked: Array<{ url: URL; headers: Record<string, string> }> } {
  const asked: Array<{ url: URL; headers: Record<string, string> }> = [];
  return {
    asked,
    async get(url, headers) {
      const parsed = new URL(url);
      asked.push({ url: parsed, headers });
      const next = answer(parsed);
      if (next instanceof Error) {
        throw next;
      }
      return next;
    }
  };
}

const first = (url: URL) => url.searchParams.get('songmid') === '000aaaaaaaaaa1';

/** The search, two songs' records and their lyrics. */
function usual(lyrics: (url: URL) => Reply | Error = url => qq(first(url) ? 'lyric' : 'lyric-live')) {
  return serve(url => {
    if (url.pathname.endsWith('smartbox_new.fcg')) return qq('smartbox');
    if (url.pathname.endsWith('fcg_play_single_song.fcg')) return qq(first(url) ? 'single-1' : 'single-2');
    return lyrics(url);
  });
}

test('the lyrics of the first songs are found, each saying what it is', async () => {
  const http = usual();
  const answer = await new QQMusic(http).lookup(small(), signal());
  assert.equal(answer.status, 'found');
  const candidates = answer.status === 'found' ? answer.candidates : [];
  assert.equal(candidates.length, MAX_CANDIDATES, 'the third song is not fetched');
  const one = candidates[0]!;
  assert.deepEqual(one.claim, { title: 'Small Hours (Placeholder Remaster)', artist: 'Example Artist', album: 'Example Album', duration_ms: 7_000 });
  assert.equal(candidates[1]?.claim.duration_ms, 61_000, 'the live take says its own length; the resolver judges it');
  assert.equal(one.document.timing, 'line');
  assert.deepEqual(
    one.document.lines.map(l => [l.start_ms, l.text]),
    [[4_200, 'Stay until the morning'], [8_000, "Don't count the placeholder words"], [12_000, 'Third placeholder line']],
    'the headings are not sung, and the text is not left escaped'
  );
  assert.deepEqual(one.document.credits, [{ name: 'A Writer', role: 'lyricist' }, { name: 'A Composer', role: 'composer' }, { name: 'Another One', role: 'composer' }]);

  assert.equal(http.asked[0]?.url.searchParams.get('key'), 'Example Artist Small Hours');
  assert.equal(http.asked.length, 1 + MAX_CANDIDATES * 2);
  for (const { url, headers } of http.asked) {
    assert.match(headers['User-Agent'] ?? '', /^Chilpa-Lyrics\/\d+\.\d+\.\d+ \(https:\/\/chilpa\.app\)$/, 'it says who it is');
    assert.equal(headers.Referer, url.pathname.endsWith('fcg_query_lyric_new.fcg') ? 'https://y.qq.com/' : undefined, 'only the lyrics carry the page they are asked from');
    assert.equal(headers.Cookie, undefined);
  }
});

test('a translation sits on the lines with the same stamps', async () => {
  const answer = await new QQMusic(usual()).lookup(small(), signal());
  const layers = answer.status === 'found' ? answer.candidates.map(c => c.document.layers) : [];
  assert.deepEqual(layers[0], [{ kind: 'translation', language: 'zh', lines: [{ line: 0, text: '第一行占位符' }, { line: 1, text: '第二行占位符' }] }]);
  assert.equal(layers[1], undefined, 'a song without one has no layer');
});

test('a song whose record cannot be had is judged on the names of the search', async () => {
  const http = serve(url => {
    if (url.pathname.endsWith('smartbox_new.fcg')) return qq('smartbox');
    if (url.pathname.endsWith('fcg_play_single_song.fcg')) return reply(500, '');
    return qq(first(url) ? 'lyric' : 'lyric-live');
  });
  const answer = await new QQMusic(http).lookup(small(), signal());
  assert.deepEqual(answer.status === 'found' ? answer.candidates[0]?.claim : undefined, { title: 'Small Hours', artist: 'Example Artist' });
});

test('nothing listed is none, after the barest names were tried too', async () => {
  const http = serve(() => qq('smartbox-empty'));
  assert.deepEqual(await new QQMusic(http).lookup({ title: 'Song (Remastered)', artist: 'Someone feat. Other' }, signal()), { status: 'none' });
  assert.deepEqual(http.asked.map(a => a.url.searchParams.get('key')), ['Someone feat. Other Song (Remastered)', 'Someone Song']);
});

test('songs with no lyrics are none', async () => {
  assert.deepEqual(await new QQMusic(usual(() => qq('lyric-none'))).lookup(small(), signal()), { status: 'none' });
  const empty = reply(200, JSON.stringify({ retcode: 0, code: 0, subcode: 0, lyric: '', trans: '' }));
  assert.deepEqual(await new QQMusic(usual(() => empty)).lookup(small(), signal()), { status: 'none' });
});

test('a refusal, a busy server and a dead network are failures, never none', async () => {
  const refused = await new QQMusic(usual(() => qq('lyric-refused'))).lookup(small(), signal());
  assert.deepEqual(refused, { status: 'failed', error: 'QQ Music refused the lyrics (-1310)' });
  const search = await new QQMusic(serve(() => reply(200, '{"code":2001,"subcode":0}'))).lookup(small(), signal());
  assert.deepEqual(search, { status: 'failed', error: 'QQ Music refused the search (2001)' });
  const busy = await new QQMusic(serve(() => reply(429, '', 8_000))).lookup(small(), signal());
  assert.deepEqual(busy, { status: 'failed', error: 'QQ Music is busy (429)', retryAfterMs: 8_000 });
  assert.equal((await new QQMusic(serve(() => reply(500, ''))).lookup(small(), signal())).status, 'failed');
  assert.equal((await new QQMusic(serve(() => reply(200, '<html>'))).lookup(small(), signal())).status, 'failed');
  assert.deepEqual(await new QQMusic(serve(() => new Error('offline'))).lookup(small(), signal()), { status: 'failed', error: 'QQ Music could not be reached: offline' });
});

test('one song refused and another answered is found', async () => {
  const answer = await new QQMusic(usual(url => (first(url) ? qq('lyric-refused') : qq('lyric-live')))).lookup(small(), signal());
  assert.deepEqual(answer.status === 'found' ? answer.candidates.map(c => c.claim.title) : [], ['Small Hours (Live)']);
});

test('without a title or an artist nobody is asked', async () => {
  const http = usual();
  assert.deepEqual(await new QQMusic(http).lookup({ title: ' ', artist: 'x' }, signal()), { status: 'none' });
  assert.equal(http.asked.length, 0);
});

test('what was kept can be read again', async () => {
  const provider = new QQMusic(usual());
  const answer = await provider.lookup(small(), signal());
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.deepEqual(provider.read(one?.raw ?? ''), one);
  assert.equal(provider.read('not json'), undefined);
  assert.equal(provider.read('{"name":"x"}'), undefined);
});
