import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCache } from '../src/cache/memory.ts';
import type { Track } from '../src/matching/judge.ts';
import { Amll, INDEX_FOR_MS } from '../src/providers/amll/index.ts';
import type { Reply } from '../src/providers/http.ts';
import { Resolver } from '../src/resolver/resolver.ts';
import { Routed, fixture, reply } from './helpers.ts';

const INDEX = '/metadata/raw-lyrics-index.jsonl';
const FIRST = '1700000000001-1000001-aaaaaaaa.ttml';
const LIVE = '1700000000002-1000001-bbbbbbbb.ttml';
const ALIASED = '1700000000003-1000002-cccccccc.ttml';
const signal = () => new AbortController().signal;
const small = (more: Partial<Track> = {}): Track => ({ title: 'Small Hours', artist: 'Example Artist', ...more });
const index = () => reply(200, fixture('amll/index.jsonl'));
const words = () => reply(200, fixture('amll/words.ttml'));
const files = (http: Routed) => http.asked.map(u => decodeURIComponent(u.pathname.split('/').at(-1) ?? ''));

function routed(routes: Record<string, Reply | Error> = {}): Routed {
  return new Routed({ [INDEX]: index(), ...routes });
}

test('a file is read with its words, its voices and what is laid over it', async () => {
  const http = routed({ [FIRST]: words() });
  const answer = await new Amll(http).lookup(small({ isrc: 'qzes72500001' }), signal());
  assert.equal(answer.status, 'found');
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.deepEqual(one?.claim, { title: 'Small Hours', artist: 'Example Artist', album: 'Example Album', isrc: 'QZES72500001' });
  const doc = one!.document;
  assert.equal(doc.timing, 'syllable');
  assert.equal(doc.lines[0]?.text, 'Stay until dawn');
  assert.equal(doc.lines[0]?.background, '(ooh)');
  assert.equal(doc.lines[1]?.text, '置き字', 'characters with nothing between them are one run');
  assert.deepEqual(doc.layers?.map(l => [l.kind, l.language, l.lines[0]?.text]), [['translation', 'es', 'Quédate'], ['romanization', 'und', 'sutei']]);
  assert.deepEqual(doc.agents?.map(a => a.kind), ['person', 'other']);
  assert.equal(doc.credits?.[0]?.name, 'A Writer');
});

test('no candidate claims a length: the file only says where its last line ends', async () => {
  const answer = await new Amll(routed({ [FIRST]: words() })).lookup(small(), signal());
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.equal(one?.claim.duration_ms, undefined);
  assert.equal(one?.document.duration_ms, undefined);
});

test('the same recording comes first, and at most three files are fetched', async () => {
  const http = routed({ [FIRST]: words(), [LIVE]: words(), [ALIASED]: words() });
  const answer = await new Amll(http).lookup(small({ isrc: 'QZES72500001' }), signal());
  assert.equal(answer.status === 'found' ? answer.candidates.length : 0, 3);
  assert.deepEqual(files(http), ['raw-lyrics-index.jsonl', FIRST, LIVE, ALIASED], 'the entry by another artist is not fetched');
  assert.equal(answer.status === 'found' ? answer.candidates[0]?.claim.isrc : '', 'QZES72500001');
});

test('an entry under several names claims the ones closest to the track', async () => {
  const provider = new Amll(routed({ [ALIASED]: words() }));
  const answer = await provider.lookup({ title: '小さな時間', artist: '例のアーティスト', isrc: 'QZES72500004' }, signal());
  assert.deepEqual(answer.status === 'found' ? answer.candidates[0]?.claim : undefined, { title: '小さな時間', artist: '例のアーティスト', album: '小さな時間', isrc: 'QZES72500004' });

  const other = await provider.lookup({ title: '小さな時間', artist: '例のアーティスト' }, signal());
  assert.equal(other.status === 'found' ? other.candidates[0]?.claim.isrc : '', 'QZES72500003', 'without an ISRC to go by, the first it states');
});

test('a title with quotes is found, and a file name with a comma is fetched', async () => {
  const http = routed({ '1700000000005-1000003%2C1000004-eeeeeeee.ttml': words() });
  const answer = await new Amll(http).lookup({ title: 'Say "Hello"', artist: 'Example Artist' }, signal());
  assert.equal(answer.status, 'found');
});

test('a song that is not in the index is none, and no file is asked for', async () => {
  const http = routed();
  assert.deepEqual(await new Amll(http).lookup({ title: 'Not There At All', artist: 'Example Artist' }, signal()), { status: 'none' });
  assert.deepEqual(await new Amll(http).lookup({ title: 'Small Hours', artist: 'Nobody Listed' }, signal()), { status: 'none' }, 'the title alone is not enough');
  assert.deepEqual(await new Amll(http).lookup({ title: 'Traversal', artist: 'Example Artist' }, signal()), { status: 'none' }, 'a file name that is not one is never fetched');
  assert.ok(http.asked.every(u => u.pathname.endsWith(INDEX)));
  assert.deepEqual(await new Amll(routed()).lookup({ title: ' ', artist: 'x' }, signal()), { status: 'none' });
});

test('a file that is gone is none; a file that could not be fetched is a failure', async () => {
  assert.deepEqual(await new Amll(routed()).lookup({ title: 'Gone Missing', artist: 'Example Artist' }, signal()), { status: 'none' });
  const broken = await new Amll(routed({ '1700000000007-1000005-ffffffff.ttml': reply(500, '') })).lookup({ title: 'Gone Missing', artist: 'Example Artist' }, signal());
  assert.equal(broken.status, 'failed');
  const down = await new Amll(routed({ '1700000000007-1000005-ffffffff.ttml': new Error('offline') })).lookup({ title: 'Gone Missing', artist: 'Example Artist' }, signal());
  assert.deepEqual(down, { status: 'failed', error: 'offline' });
  const unread = await new Amll(routed({ '1700000000007-1000005-ffffffff.ttml': reply(200, 'not xml') })).lookup({ title: 'Gone Missing', artist: 'Example Artist' }, signal());
  assert.deepEqual(unread, { status: 'none' }, 'a file with no lyrics to read is not a candidate');
});

test('an index that cannot be had is a failure, never none', async () => {
  assert.equal((await new Amll(new Routed({ [INDEX]: reply(503, '') })).lookup(small(), signal())).status, 'failed');
  assert.equal((await new Amll(new Routed({ [INDEX]: new Error('offline') })).lookup(small(), signal())).status, 'failed');
  assert.equal((await new Amll(new Routed({ [INDEX]: reply(200, '<html>not the index</html>') })).lookup(small(), signal())).status, 'failed');
});

test('the index is read once and kept for hours', async () => {
  const clock = { ms: 1_700_000_000_000 };
  const routes: Record<string, Reply | Error> = { [INDEX]: index(), [FIRST]: words() };
  const http = new Routed(routes);
  const provider = new Amll(http, { now: () => clock.ms });
  const indexReads = () => http.asked.filter(u => u.pathname.endsWith(INDEX)).length;
  await provider.lookup(small(), signal());
  await provider.lookup(small(), signal());
  assert.equal(indexReads(), 1);
  clock.ms += INDEX_FOR_MS + 1;
  await provider.lookup(small(), signal());
  assert.equal(indexReads(), 2, 'an old index is read again');
  clock.ms += INDEX_FOR_MS + 1;
  routes[INDEX] = reply(503, '');
  assert.equal((await provider.lookup(small(), signal())).status, 'found', 'and when it cannot be, the one in hand still answers');
});

test('it says who it is', async () => {
  let agent = '';
  await new Amll({ get: async (_, headers) => ((agent = headers['User-Agent'] ?? ''), index()) }).lookup({ title: 'Not There', artist: 'x' }, signal());
  assert.match(agent, /^Chilpa-Lyrics\/\d+\.\d+\.\d+ \(https:\/\/chilpa\.app\)$/);
});

test('what was kept can be read again', async () => {
  const provider = new Amll(routed({ [FIRST]: words() }));
  const answer = await provider.lookup(small(), signal());
  const one = answer.status === 'found' ? answer.candidates[0]! : undefined;
  assert.deepEqual(provider.read(one?.raw ?? ''), one);
  assert.equal(provider.read('not json'), undefined);
  assert.equal(provider.read('{"ttml":"<tt/>"}'), undefined);
});

test('the resolver takes its words for a track it fits', async () => {
  const resolver = new Resolver({ providers: [new Amll(routed({ [FIRST]: words(), [LIVE]: reply(200, fixture('amll/words.ttml').replace('Small Hours', 'Small Hours (Live)')) }))], cache: new MemoryCache() });
  const found = await resolver.resolve(small({ duration_ms: 7_200 }), { minimumSync: 'unsynced' });
  assert.equal(found.status === 'found' ? found.document.source?.provider : found.status, 'amll');
  assert.equal(found.status === 'found' ? found.document.timing : '', 'syllable');

  // The entry with another ISRC is another recording; the one that states
  // none is judged by its names.
  const another = await resolver.resolve(small({ isrc: 'QZES79999999' }), { minimumSync: 'unsynced' });
  assert.deepEqual(another.status === 'found' ? another.document.source?.claim : undefined, { title: 'Small Hours (Live)', artist: 'Example Artist', album: 'Example Album' });
});
