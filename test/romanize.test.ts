import test from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeRomanizer, readRomanization } from '../src/romanize/claude.ts';
import { languageOf, needsRomanization, readRomanizeRequest } from '../src/romanize/contract.ts';
import type { RomanizeRequest } from '../src/romanize/contract.ts';
import { Romanization } from '../src/romanize/service.ts';
import type { Romanizer } from '../src/romanize/service.ts';
import type { Model, Prompt } from '../src/translate/claude.ts';
import { ModelError } from '../src/translate/claude.ts';
import { MemoryTranslations } from '../src/translate/store.ts';
import { MemoryCache } from '../src/cache/memory.ts';
import { build } from '../src/service.ts';
import { handle } from '../src/api/handler.ts';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';

const request = (lines = ['明日は晴れる', 'Hello', '東京', '明日は晴れる']): RomanizeRequest => ({ lines, from: 'ja', scheme: 'standard' });
const signal = () => new AbortController().signal;
const completion = (lines: Array<{ line: number; text: string | null }>) => JSON.stringify({ lines });

test('romanization accepts bounded original lines and a source language, never a translation target', () => {
  assert.deepEqual(readRomanizeRequest({ schema: 1, from: 'ja', lines: ['東京'] }), request(['東京']));
  for (const body of [{ schema: 2, lines: ['東京'] }, { schema: 1, lines: [] }, { schema: 1, lines: ['x'.repeat(501)] },
    { schema: 1, lines: ['東京'], from: 'ja_XX' }, { schema: 1, lines: ['東京'], scheme: 'invented' }]) {
    assert.throws(() => readRomanizeRequest(body));
  }
  assert.equal(languageOf('ja'), 'ja-Latn-hepburn');
  assert.equal(languageOf('zh-Hant'), 'zh-Latn-pinyin');
  assert.equal(languageOf('ko'), 'ko-Latn');
  assert.equal(languageOf(), 'und-Latn');
  assert.equal(needsRomanization('café Straße ¡Sí! 123'), false);
  for (const text of ['𠮷', '東京', '한글', '中文', 'ไทย', 'Mixed 世界']) assert.equal(needsRomanization(text), true);
  assert.equal(readRomanizeRequest({ schema: 1, lines: ['𠮷'.repeat(500)] }).lines[0], '𠮷'.repeat(500));
});

test('the model sees the whole document, repeated lines and explicit romanization rules', async () => {
  let seen: Prompt | undefined;
  const model: Model = { async complete(prompt) {
    seen = prompt;
    return { text: completion([{ line: 0, text: 'Ashita wa hareru' }, { line: 2, text: 'Tōkyō' }, { line: 3, text: 'Ashita wa hareru' }]), refused: false };
  } };
  const answer = await new ClaudeRomanizer(model, 'test').romanize(request(), signal());
  assert.deepEqual(answer, { status: 'found', lines: ['Ashita wa hareru', '', 'Tōkyō', 'Ashita wa hareru'] });
  assert.deepEqual(JSON.parse(seen!.messages[0]!.content).lines, request().lines);
  assert.deepEqual(JSON.parse(seen!.messages[0]!.content).indices, [0, 2, 3]);
  assert.match(seen!.system, /Do not translate/);
  assert.match(seen!.system, /Hepburn/);
  assert.match(seen!.system, /mixed-language/);
});

test('wrong indices, omitted lines and non-Latin answers fail validation; unknown readings may stay absent', () => {
  for (const text of ['not JSON', completion([{ line: 0, text: 'Tōkyō' }]), completion([{ line: 0, text: 'Tōkyō' }, { line: 0, text: 'x' }, { line: 3, text: 'x' }]),
    completion([{ line: 0, text: '東京' }, { line: 2, text: 'Tōkyō' }, { line: 3, text: 'Ashita' }])]) {
    assert.equal(typeof readRomanization(text, request()), 'string');
  }
  assert.deepEqual(readRomanization(completion([{ line: 0, text: null }, { line: 2, text: 'Tōkyō' }, { line: 3, text: null }]), request()), ['', '', 'Tōkyō', '']);
});

test('malformed completions retry once and remain failures; transport failures keep their pause', async () => {
  let calls = 0;
  const bad: Model = { async complete() { calls++; return { text: '{}', refused: false }; } };
  assert.equal((await new ClaudeRomanizer(bad, 'test').romanize(request(), signal())).status, 'failed');
  assert.equal(calls, 2);
  const unavailable: Model = { async complete() { throw new ModelError('busy', 60_000); } };
  assert.deepEqual(await new ClaudeRomanizer(unavailable, 'test').romanize(request(), signal()), { status: 'failed', error: 'busy', retryAfterMs: 60_000 });
});

function fake(delay = 0, model = 'test'): Romanizer & { calls: number } {
  return { id: 'claude', model, calls: 0, configured: () => true,
    async romanize(asked, abort) {
      this.calls++;
      if (delay) await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        abort.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
      return { status: 'found', lines: asked.lines.map(text => needsRomanization(text) ? 'Tōkyō' : '') };
    }
  };
}

test('one generation serves simultaneous clients and is then served from the shared cache', async () => {
  const generator = fake(20);
  const store = new MemoryTranslations();
  const service = new Romanization({ romanizer: generator, store });
  const [a, b] = await Promise.all([service.romanize(request()), service.romanize(request())]);
  assert.deepEqual(a, b);
  assert.equal(generator.calls, 1);
  assert.equal(a.status, 'found');
  if (a.status === 'found') {
    assert.equal(a.layer.kind, 'romanization');
    assert.deepEqual(a.layer.lines.map(line => line.line), [0, 2, 3]);
  }
  await new Romanization({ romanizer: generator, store }).romanize(request());
  assert.equal(generator.calls, 1);
  await service.romanize({ ...request(), from: 'zh' });
  assert.equal(generator.calls, 2, 'source language is part of the cache key');
  const newer = fake(0, 'new-model');
  await new Romanization({ romanizer: newer, store }).romanize(request());
  assert.equal(newer.calls, 1, 'a model change does not keep an old generated reading');
});

test('plain Latin makes no model call; late work is shared and retained after the response', async () => {
  const generator = fake(25);
  const service = new Romanization({ romanizer: generator, store: new MemoryTranslations(), deadlineMs: 1 });
  assert.deepEqual(await service.romanize(request(['café', 'Hello'])), { status: 'none' });
  assert.equal(generator.calls, 0);
  const work: Promise<unknown>[] = [];
  const defer = (promise: Promise<unknown>) => { work.push(promise); };
  assert.equal((await service.romanize(request(), defer)).status, 'failed');
  await service.romanize(request(), defer);
  assert.equal(generator.calls, 1);
  await Promise.all(work);
  assert.equal((await service.romanize(request())).status, 'found');
  assert.equal(generator.calls, 1);
});

test('in-flight work is bounded and aborted at its hard deadline', async () => {
  const generator = fake(100);
  let now = Date.now();
  const service = new Romanization({ romanizer: generator, store: new MemoryTranslations(), deadlineMs: 1, hardTimeoutMs: 40, now: () => now });
  const work: Promise<unknown>[] = [];
  for (let i = 0; i < 8; i++) await service.romanize(request([`東京 ${i}`]), promise => { work.push(promise); });
  const busy = await service.romanize(request(['東京 overflow']));
  assert.equal(busy.status, 'failed');
  assert.equal(generator.calls, 8);
  await Promise.all(work);
  now += 60_000;
  assert.equal((await service.romanize(request(['東京 again']), promise => { work.push(promise); })).status, 'failed');
  assert.equal(generator.calls, 9, 'completed jobs release their slots');
  await Promise.all(work);
});

test('the hard deadline releases the caller even if a broken provider ignores cancellation', async () => {
  const generator: Romanizer = { id: 'broken', model: 'test', configured: () => true, romanize: () => new Promise(() => {}) };
  const service = new Romanization({ romanizer: generator, store: new MemoryTranslations(), deadlineMs: 100, hardTimeoutMs: 5 });
  const result = await service.romanize(request());
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.error, 'the romanizer timed out');
});

test('the HTTP operation is separate, opt-in, bounded and uses the shared generation allowance', async () => {
  const service = build({ cache: new MemoryCache() });
  service.romanization = new Romanization({ romanizer: fake(), store: new MemoryTranslations() });
  service.translatePerMinute = 1;
  const ask = (body: unknown, method = 'POST', user = 'Chilpa/test') => new Request('https://lyrics.chilpa.app/v1/lyrics/romanize', {
    method, headers: { 'User-Agent': user, 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {})
  });
  assert.equal((await handle(ask({}, 'GET'), service, 'romanize-method')).status, 405);
  assert.equal((await handle(ask({}, 'POST', 'Other'), service, 'romanize-agent')).status, 403);
  assert.equal((await handle(ask({ schema: 1, lines: [] }), service, 'romanize-bad')).status, 400);
  const found = await handle(ask({ schema: 1, ...request(['東京']) }), service, 'romanize-once');
  assert.equal(found.status, 200);
  assert.equal((await found.json() as { layer: { kind: string } }).layer.kind, 'romanization');
  assert.equal((await handle(ask({ schema: 1, ...request(['東京']) }), service, 'romanize-once')).status, 429);
  assert.equal(build({ cache: new MemoryCache(), translator: 'off' }).romanization, undefined);
});

test('the romanization golden contract is shared with the native client', async () => {
  const golden = JSON.parse(readFileSync(new NodeURL('./golden/romanize-found.json', import.meta.url), 'utf8'));
  const service = build({ cache: new MemoryCache() });
  service.romanization = new Romanization({ romanizer: fake(), store: new MemoryTranslations() });
  const response = await handle(new Request('https://lyrics.chilpa.app/v1/lyrics/romanize', {
    method: 'POST', headers: { 'User-Agent': 'Chilpa/golden', 'Content-Type': 'application/json' }, body: JSON.stringify(golden.request)
  }), service, 'romanize-golden');
  assert.equal(response.status, golden.status);
  assert.deepEqual(await response.json(), golden.response);
});

test('the HTTP byte limit also rejects multibyte text without Content-Length before generation', async () => {
  const generator = fake();
  const service = build({ cache: new MemoryCache() });
  service.romanization = new Romanization({ romanizer: generator, store: new MemoryTranslations() });
  const response = await handle(new Request('https://lyrics.chilpa.app/v1/lyrics/romanize', {
    method: 'POST', headers: { 'User-Agent': 'Chilpa/utf8-limit' },
    body: JSON.stringify({ schema: 1, lines: Array(200).fill('漢'.repeat(500)) })
  }), service, 'romanize-byte-limit');
  assert.equal(response.status, 413);
  assert.equal(generator.calls, 0);
});
