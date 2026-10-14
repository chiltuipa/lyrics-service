import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequest } from '../src/api/contract.ts';
import { MAX_LINES, MAX_LINE_CHARS, readTranslateRequest } from '../src/translate/contract.ts';

const LINES = ['Hello darkness, my old friend', "I've come to talk with you again"];

test('a translate request carries its lines, the target and what is known of the track', () => {
  const read = readTranslateRequest({ schema: 1, language: ' es ', from: 'en', track: { title: 'Song', artist: 'Someone', duration_ms: 200_000 }, lines: LINES });
  assert.deepEqual(read, { language: 'es', from: 'en', track: { title: 'Song', artist: 'Someone', duration_ms: 200_000 }, lines: LINES });
});

test('the track and the source language are optional', () => {
  assert.deepEqual(readTranslateRequest({ schema: 1, language: 'es', lines: LINES }), { language: 'es', lines: LINES });
});

test('a request without lines, with too many, or with a line that is not short text cannot be read', () => {
  const bad = (body: unknown, message: RegExp) => assert.throws(() => readTranslateRequest(body), (error: unknown) => error instanceof BadRequest && message.test(error.message));
  bad({ schema: 1, language: 'es' }, /lines/);
  bad({ schema: 1, language: 'es', lines: [] }, /lines/);
  bad({ schema: 1, language: 'es', lines: Array.from({ length: MAX_LINES + 1 }, () => 'la') }, /lines/);
  bad({ schema: 1, language: 'es', lines: ['ok', 7] }, /lines/);
  bad({ schema: 1, language: 'es', lines: ['x'.repeat(MAX_LINE_CHARS + 1)] }, /lines/);
  bad({ schema: 1, lines: LINES }, /language/);
  bad({ schema: 1, language: 'not a language code!', lines: LINES }, /language/);
  bad({ schema: 2, language: 'es', lines: LINES }, /schema/);
});

import { accept, layerFrom, plan } from '../src/translate/gate.ts';

test('a plan asks each distinct line once and leaves a line without letters as it is', () => {
  const made = plan(['Oh, oh, oh', 'Hello darkness', '...', 'Hello darkness ', '1234', 'Goodbye']);
  assert.deepEqual(made.asked, ['Oh, oh, oh', 'Hello darkness', 'Goodbye']);
  assert.deepEqual(made.slots, [0, 1, undefined, 1, undefined, 2]);
});

test('an answer is accepted only with one line per line asked, none empty, in the script of the language wanted', () => {
  const asked = ['Hello darkness', 'Goodbye'];
  assert.equal(accept(asked, ['Hola, oscuridad', 'Adiós'], 'es'), undefined);
  assert.match(accept(asked, ['Hola, oscuridad'], 'es')!, /2 lines/);
  assert.match(accept(asked, ['Hola, oscuridad', '  '], 'es')!, /empty/);
  assert.match(accept(asked, ['こんにちは、闇', 'Adiós'], 'es')!, /script/);
  assert.equal(accept(['東京 calling'], ['東京 llamando'], 'es'), undefined, 'what the original carried may stay');
  assert.equal(accept(asked, ['こんにちは、闇', 'さようなら'], 'ja'), undefined);
  assert.match(accept(asked, ['Hello darkness', 'さようなら'], 'ja')!, /script/, 'a Latin line for a Japanese reader is not translated');
});

test('the layer answers by position, shares one translation between repeated lines and leaves out what says the same', () => {
  const lines = ['Oh, oh, oh', 'Hello darkness', 'Hello darkness', 'Taxi', 'Goodbye'];
  const made = plan(lines);
  const layer = layerFrom(lines, made, ['Oh, oh, oh', 'Hola, oscuridad', 'taxi', 'Adiós'], 'es', 'test');
  assert.deepEqual(layer, {
    kind: 'translation',
    language: 'es',
    provider: 'test',
    lines: [{ line: 1, text: 'Hola, oscuridad' }, { line: 2, text: 'Hola, oscuridad' }, { line: 4, text: 'Adiós' }]
  });
});

import { Claude, ModelError } from '../src/translate/claude.ts';
import type { Model, Prompt } from '../src/translate/claude.ts';

/** A model that answers from a list, in order, and remembers what it was asked. */
class Scripted implements Model {
  readonly prompts: Prompt[] = [];
  private readonly answers: Array<string | Error>;
  constructor(answers: Array<string | Error>) {
    this.answers = [...answers];
  }
  async complete(prompt: Prompt): Promise<{ text: string; refused: boolean }> {
    this.prompts.push(prompt);
    const next = this.answers.shift();
    if (next === undefined) {
      throw new Error('nothing more was scripted');
    }
    if (next instanceof Error) {
      throw next;
    }
    return { text: next, refused: false };
  }
}

const JOB = { lines: ['Hello darkness', 'Goodbye'], to: 'es', from: 'en', title: 'Song', artist: 'Someone' };
const signal = () => new AbortController().signal;

test('the lines go numbered with the song and the languages, and come back by number', async () => {
  const model = new Scripted(['1. Hola, oscuridad\n2. Adiós']);
  const answer = await new Claude(model, 'test-model').translate(JOB, signal());
  assert.deepEqual(answer, { status: 'found', lines: ['Hola, oscuridad', 'Adiós'] });
  const [prompt] = model.prompts;
  assert.match(prompt!.system, /\bes\b/);
  assert.match(prompt!.system, /\ben\b/);
  const user = prompt!.messages[0]!.content;
  assert.match(user, /Song/);
  assert.match(user, /Someone/);
  assert.match(user, /^1\. Hello darkness$/m);
  assert.match(user, /^2\. Goodbye$/m);
});

test('an answer with the wrong shape is asked again once, with what was wrong', async () => {
  const model = new Scripted(['Here you go:\n1. Hola, oscuridad', '1. Hola, oscuridad\n2. Adiós']);
  const answer = await new Claude(model, 'test-model').translate(JOB, signal());
  assert.deepEqual(answer, { status: 'found', lines: ['Hola, oscuridad', 'Adiós'] });
  assert.equal(model.prompts.length, 2);
  const again = model.prompts[1]!.messages;
  assert.equal(again.length, 3);
  assert.equal(again[1]!.role, 'assistant');
  assert.match(again[2]!.content, /\b2\b/);
});

test('two answers that cannot be believed mean there is no translation', async () => {
  const model = new Scripted(['1. Hola', '1. Hola\n2. Adiós\n3. Extra']);
  assert.deepEqual(await new Claude(model, 'test-model').translate(JOB, signal()), { status: 'none' });
  assert.equal(model.prompts.length, 2);
});

test('a model that cannot be asked is a failure, with the pause it asked for', async () => {
  const model = new Scripted([new ModelError('no credit left', 86_400_000)]);
  assert.deepEqual(await new Claude(model, 'test-model').translate(JOB, signal()), { status: 'failed', error: 'no credit left', retryAfterMs: 86_400_000 });
  const broken = new Scripted([new Error('socket hang up')]);
  assert.deepEqual(await new Claude(broken, 'test-model').translate(JOB, signal()), { status: 'failed', error: 'socket hang up' });
});

test('without a model the translator is unconfigured and says so', async () => {
  const translator = new Claude(undefined, 'test-model');
  assert.equal(translator.configured(), false);
  assert.equal(new Claude(new Scripted([]), 'test-model').configured(), true);
});

import { DatabaseSync } from 'node:sqlite';
import type { Sql, Value } from '../src/cache/sql.ts';
import { MemoryTranslations, SqlTranslations, keyOf } from '../src/translate/store.ts';
import type { TranslationStore } from '../src/translate/store.ts';

/** A SQLite file in memory as a driver, as the daemon wraps one. */
function sqlite(): Sql {
  const database = new DatabaseSync(':memory:');
  const named = (params: Value[]) => Object.fromEntries(params.map((value, i) => [`?${i + 1}`, value]));
  return {
    async all(query, params) {
      return database.prepare(query).all(named(params)) as Array<Record<string, unknown>>;
    },
    async run(query, params) {
      database.prepare(query).run(named(params));
    }
  };
}


for (const [name, make] of [['memory', () => new MemoryTranslations()], ['sql', () => new SqlTranslations(sqlite())]] as Array<[string, () => TranslationStore]>) {
  test(`${name}: a translation is kept by its lines and language, and found again as it was`, async () => {
    const store = make();
    const key = await keyOf(['Hello'], 'es');
    assert.equal(await store.get(key), undefined);
    await store.put(key, { answers: ['Hola'], model: 'test-model', prompt: 1, fetchedAt: 1_700_000_000 });
    assert.deepEqual(await store.get(key), { answers: ['Hola'], model: 'test-model', prompt: 1, fetchedAt: 1_700_000_000 });
    assert.equal(await store.get(await keyOf(['Hello'], 'fr')), undefined, 'another language is another row');
    assert.equal(await store.get(await keyOf(['Hello', 'Goodbye'], 'es')), undefined, 'other lines are another row');
  });

  test(`${name}: lines with no translation are remembered as such`, async () => {
    const store = make();
    const key = await keyOf(['la la la'], 'es');
    await store.put(key, { model: 'test-model', prompt: 1, fetchedAt: 1_700_000_000 });
    assert.deepEqual(await store.get(key), { model: 'test-model', prompt: 1, fetchedAt: 1_700_000_000 });
  });
}

test('the key does not depend on spacing around the lines', async () => {
  assert.equal(await keyOf([' Hello ', 'Goodbye'], 'es'), await keyOf(['Hello', 'Goodbye '], 'ES'));
  assert.notEqual(await keyOf(['Hello', 'Goodbye'], 'es'), await keyOf(['Hello Goodbye'], 'es'));
});

import { NONE_FOR_S, Translation } from '../src/translate/service.ts';
import type { Answer as TranslatorAnswer, Job, Translator } from '../src/translate/translator.ts';

/** A translator that answers what it is told to, after a delay. */
class FakeTranslator implements Translator {
  readonly id = 'fake';
  readonly model = 'fake-model';
  calls = 0;
  jobs: Job[] = [];
  isConfigured = true;
  answer: TranslatorAnswer;
  delayMs: number;
  constructor(answer: TranslatorAnswer, delayMs = 0) {
    this.answer = answer;
    this.delayMs = delayMs;
  }
  configured(): boolean {
    return this.isConfigured;
  }
  async translate(job: Job, signal: AbortSignal): Promise<TranslatorAnswer> {
    this.calls += 1;
    this.jobs.push(job);
    if (this.delayMs > 0) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, this.delayMs);
        signal.addEventListener('abort', () => (clearTimeout(timer), resolve()));
      });
    }
    return this.answer;
  }
}

function translation(translator: Translator, options: { deadlineMs?: number } = {}) {
  const clock = { ms: 1_700_000_000_000 };
  const store = new MemoryTranslations();
  const service = new Translation({ translator, store, now: () => clock.ms, deadlineMs: options.deadlineMs ?? 500, hardTimeoutMs: 2_000 });
  const deferred: Array<Promise<unknown>> = [];
  const translate = async (lines: string[], language = 'es') => {
    const resolution = await service.translate({ language, lines, from: 'en' }, work => deferred.push(work));
    return resolution;
  };
  const settle = () => Promise.all(deferred.splice(0));
  return { clock, store, service, translate, settle };
}

const SPANISH: TranslatorAnswer = { status: 'found', lines: ['Hola, oscuridad', 'Adiós'] };

test('a translation is made once and then served from the store', async () => {
  const fake = new FakeTranslator(SPANISH);
  const { translate, settle } = translation(fake);
  const first = await translate(['Hello darkness', 'Goodbye']);
  assert.deepEqual(first, { status: 'found', layer: { kind: 'translation', language: 'es', provider: 'fake', lines: [{ line: 0, text: 'Hola, oscuridad' }, { line: 1, text: 'Adiós' }] } });
  assert.deepEqual(fake.jobs[0], { lines: ['Hello darkness', 'Goodbye'], to: 'es', from: 'en' });
  await settle();
  assert.deepEqual(await translate(['Hello darkness', 'Goodbye', 'Hello darkness']), {
    status: 'found',
    layer: { kind: 'translation', language: 'es', provider: 'fake', lines: [{ line: 0, text: 'Hola, oscuridad' }, { line: 1, text: 'Adiós' }, { line: 2, text: 'Hola, oscuridad' }] }
  });
  assert.equal(fake.calls, 1, 'the same lines in the same language are not asked again');
});

test('lines without letters, or a translator without its key, need no asking', async () => {
  const fake = new FakeTranslator(SPANISH);
  const { translate } = translation(fake);
  assert.deepEqual(await translate(['...', '1234']), { status: 'none' });
  fake.isConfigured = false;
  assert.deepEqual(await translate(['Hello darkness']), { status: 'none' });
  assert.equal(fake.calls, 0);
});

test('a failure pauses the translator, and the pause is answered without asking again', async () => {
  const fake = new FakeTranslator({ status: 'failed', error: 'no credit left', retryAfterMs: 3_600_000 });
  const { translate, settle } = translation(fake);
  assert.deepEqual(await translate(['Hello darkness']), { status: 'failed', error: 'no credit left', retryAfterMs: 3_600_000 });
  await settle();
  const again = await translate(['Goodbye']);
  assert.equal(again.status, 'failed');
  assert.equal(fake.calls, 1);
});

test('a slow translator answers later, and what it made is kept for the next request', async () => {
  const fake = new FakeTranslator(SPANISH, 150);
  const { translate, settle } = translation(fake, { deadlineMs: 20 });
  const later = await translate(['Hello darkness', 'Goodbye']);
  assert.equal(later.status, 'failed');
  assert.ok(later.status === 'failed' && later.retryAfterMs !== undefined && later.retryAfterMs <= 5_000, 'ask again in a few seconds');
  await settle();
  const found = await translate(['Hello darkness', 'Goodbye']);
  assert.equal(found.status, 'found');
  assert.equal(fake.calls, 1);
});

test('lines the translator cannot do are remembered for a while', async () => {
  const fake = new FakeTranslator({ status: 'none' });
  const { clock, translate, settle } = translation(fake);
  assert.deepEqual(await translate(['Hello darkness']), { status: 'none' });
  await settle();
  assert.deepEqual(await translate(['Hello darkness']), { status: 'none' });
  assert.equal(fake.calls, 1);
  clock.ms += (NONE_FOR_S + 1) * 1_000;
  await translate(['Hello darkness']);
  assert.equal(fake.calls, 2, 'asked again once the memory of "none" is old');
});
