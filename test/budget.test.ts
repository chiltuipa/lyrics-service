import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Sql } from '../src/cache/sql.ts';
import { ModelError } from '../src/translate/claude.ts';
import type { Model } from '../src/translate/claude.ts';
import { DEFAULT_CALLS_PER_DAY, MemoryBudget, SqlBudget, budgeted, callsPerDay } from '../src/translate/budget.ts';

const NOON = Date.parse('2026-11-21T12:00:00Z');
const MIDNIGHT = Date.parse('2026-11-22T00:00:00Z');

function sqlite(): Sql {
  const database = new DatabaseSync(':memory:');
  const named = (params: unknown[]) => Object.fromEntries(params.map((value, i) => [`?${i + 1}`, value])) as Record<string, string | number | null>;
  return {
    all: async (query, params) => database.prepare(query).all(named(params)) as Array<Record<string, unknown>>,
    run: async (query, params) => void database.prepare(query).run(named(params))
  };
}

test('the stated calls a day, or the default when it is not a number', () => {
  assert.equal(callsPerDay(undefined), DEFAULT_CALLS_PER_DAY);
  assert.equal(callsPerDay(' 500 '), 500);
  assert.equal(callsPerDay('0'), 0, 'zero is a budget: nothing is asked');
  assert.equal(callsPerDay('many'), DEFAULT_CALLS_PER_DAY);
  assert.equal(callsPerDay('-3'), DEFAULT_CALLS_PER_DAY);
});

for (const [name, make] of [['memory', () => new MemoryBudget(2)], ['SQL', () => new SqlBudget(sqlite(), 2)]] as const) {
  test(`a ${name} budget lets the day's calls go, then waits for the next day`, async () => {
    const budget = make();
    assert.equal(await budget.take(NOON), 0);
    assert.equal(await budget.take(NOON + 1), 0);
    assert.equal(await budget.take(NOON + 2), MIDNIGHT - (NOON + 2), 'the third waits until 00:00 UTC');
    assert.equal(await budget.take(MIDNIGHT), 0, 'a new day has a new budget');
  });
}

test('the SQL count is shared by every instance over the same database', async () => {
  const sql = sqlite();
  const one = new SqlBudget(sql, 1);
  const other = new SqlBudget(sql, 1);
  assert.equal(await one.take(NOON), 0);
  assert.ok(await other.take(NOON) > 0, 'the second instance sees the first one\'s call');
});

test('a database that fails lets the call go', async () => {
  const broken: Sql = { all: async () => { throw new Error('D1 is down'); }, run: async () => { throw new Error('D1 is down'); } };
  const errors = console.error;
  console.error = () => {};
  try {
    assert.equal(await new SqlBudget(broken, 1).take(NOON), 0);
  } finally {
    console.error = errors;
  }
});

test('a spent budget fails the model call with the wait, and never reaches the model', async () => {
  let asked = 0;
  const model: Model = { async complete() { asked += 1; return { text: 'ok', refused: false }; } };
  const once = budgeted(model, new MemoryBudget(1), () => NOON);
  const signal = new AbortController().signal;
  assert.deepEqual(await once.complete({ system: '', messages: [] }, signal), { text: 'ok', refused: false });
  await assert.rejects(once.complete({ system: '', messages: [] }, signal), (error: unknown) =>
    error instanceof ModelError && error.retryAfterMs === MIDNIGHT - NOON);
  assert.equal(asked, 1);
});
