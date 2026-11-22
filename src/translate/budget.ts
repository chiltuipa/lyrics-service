/**
 * How many times a day the model may be asked, across every instance.
 *
 * Translation and romanization ask the same model, and each call, a retry
 * included, takes one from the day's budget. The Worker counts in D1, so
 * every instance shares the count. A spent budget fails the call until
 * 00:00 UTC, which the service answers as "later"; what is already made is
 * still served from the store, which is asked first.
 */

import type { Sql } from '../cache/sql.ts';
import { ModelError } from './claude.ts';
import type { Model } from './claude.ts';

/** The calls a day unless `TRANSLATOR_CALLS_PER_DAY` says otherwise. */
export const DEFAULT_CALLS_PER_DAY = 2_000;

const DAY_MS = 86_400_000;

export interface Budget {
  /** Takes one call: 0 when it may go, or the milliseconds until the budget is back. */
  take(now: number): Promise<number>;
}

/** `TRANSLATOR_CALLS_PER_DAY` as a number of calls; the default when it is not one. */
export function callsPerDay(stated: string | undefined): number {
  return stated !== undefined && /^\d{1,9}$/.test(stated.trim()) ? Number(stated.trim()) : DEFAULT_CALLS_PER_DAY;
}

function untilTomorrow(now: number): number {
  return DAY_MS - (now % DAY_MS);
}

function dayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** The model, asked only while the budget lasts. */
export function budgeted(model: Model, budget: Budget, now: () => number = () => Date.now()): Model {
  return {
    async complete(prompt, signal) {
      const wait = await budget.take(now());
      if (wait > 0) {
        throw new ModelError('the day\'s budget of translator calls is spent', wait);
      }
      return model.complete(prompt, signal);
    }
  };
}

/** A count per instance, for a runtime without a database. */
export class MemoryBudget implements Budget {
  private readonly perDay: number;
  private day = '';
  private used = 0;

  constructor(perDay: number) {
    this.perDay = perDay;
  }

  async take(now: number): Promise<number> {
    const day = dayOf(now);
    if (day !== this.day) {
      this.day = day;
      this.used = 0;
    }
    this.used += 1;
    return this.used > this.perDay ? untilTomorrow(now) : 0;
  }
}

export const BUDGET_SQL = `CREATE TABLE IF NOT EXISTS translator_calls (
  day TEXT NOT NULL PRIMARY KEY,
  used INTEGER NOT NULL
)`;

/**
 * The count in SQL, one row a day. A database that fails lets the call go
 * and says so: a passing failure of the count does not stop translating.
 */
export class SqlBudget implements Budget {
  private readonly sql: Sql;
  private readonly perDay: number;
  private ready: Promise<void> | undefined;

  constructor(sql: Sql, perDay: number) {
    this.sql = sql;
    this.perDay = perDay;
  }

  private ensure(): Promise<void> {
    this.ready ??= this.sql.run(BUDGET_SQL, []).catch(error => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  async take(now: number): Promise<number> {
    try {
      await this.ensure();
      const rows = await this.sql.all(
        'INSERT INTO translator_calls (day, used) VALUES (?1, 1) ON CONFLICT(day) DO UPDATE SET used = used + 1 RETURNING used',
        [dayOf(now)]
      );
      return Number(rows[0]?.used ?? 0) > this.perDay ? untilTomorrow(now) : 0;
    } catch (error) {
      console.error('translator budget:', error);
      return 0;
    }
  }
}
