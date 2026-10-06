/**
 * Who wins among candidates that already passed the identity check.
 *
 * The order of the decision is fixed: a valid identity first (candidates
 * that failed it never get here), then how finely the lyrics follow the
 * music, then the provider's priority. Inside one provider and one timing,
 * the better match wins.
 */

import { level } from '../model/document.ts';
import type { Timing } from '../model/document.ts';

export interface Ranked {
  timing: Timing;
  /** The provider's priority: 1 is asked to win ties before 2. */
  priority: number;
  /** The match score, from 0 to 1. */
  score: number;
}

/** Negative when `a` wins, positive when `b` does. */
export function compare(a: Ranked, b: Ranked): number {
  return level(b.timing) - level(a.timing) || a.priority - b.priority || b.score - a.score;
}

/** The winner of a list, or undefined for an empty one. */
export function best<T extends Ranked>(candidates: T[]): T | undefined {
  let winner: T | undefined;
  for (const candidate of candidates) {
    if (!winner || compare(candidate, winner) < 0) {
      winner = candidate;
    }
  }
  return winner;
}

/**
 * Whether a provider still to answer could take the win from `current`:
 * with a finer timing, or with the same one and a better priority.
 */
export function canBeat(provider: { finest: Timing; priority: number }, current: Ranked | undefined): boolean {
  if (!current) {
    return true;
  }
  const reach = level(provider.finest) - level(current.timing);
  return reach > 0 || (reach === 0 && provider.priority < current.priority);
}
