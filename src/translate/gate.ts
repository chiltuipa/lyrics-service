/**
 * What is asked of a translator, and whether its answer can be believed.
 *
 * The rules are mechanical, so they hold for any translator: a line
 * without letters is never asked, a line that repeats is asked once, the
 * answer has one line per line asked, none of them empty, each written in
 * the script of the language wanted, and a translation that says the same
 * as its original is not shown.
 */

import type { Layer, LayerLine } from '../model/document.ts';

export interface Plan {
  /** Distinct lines worth asking, in order of first appearance. */
  asked: string[];
  /** For each position, the index into `asked`, or undefined when the line stays as it is. */
  slots: Array<number | undefined>;
}

const HAS_LETTER = /\p{L}/u;

/** The lines to ask, each once. */
export function plan(lines: string[]): Plan {
  const asked: string[] = [];
  const index = new Map<string, number>();
  const slots = lines.map(line => {
    const trimmed = line.trim();
    if (!HAS_LETTER.test(trimmed)) {
      return undefined;
    }
    let slot = index.get(trimmed);
    if (slot === undefined) {
      slot = asked.length;
      asked.push(trimmed);
      index.set(trimmed, slot);
    }
    return slot;
  });
  return { asked, slots };
}

/** The scripts a reader of each language expects its letters in. */
const SCRIPTS: Record<string, RegExp> = {
  latin: /\p{Script=Latin}/u,
  han: /\p{Script=Han}/u,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  hangul: /\p{Script=Hangul}/u,
  cyrillic: /\p{Script=Cyrillic}/u,
  greek: /\p{Script=Greek}/u,
  arabic: /\p{Script=Arabic}/u,
  hebrew: /\p{Script=Hebrew}/u,
  thai: /\p{Script=Thai}/u,
  devanagari: /\p{Script=Devanagari}/u
};

const OWN: Record<string, string[]> = {
  ja: ['han', 'kana'],
  zh: ['han'],
  ko: ['hangul', 'han'],
  ru: ['cyrillic'], uk: ['cyrillic'], bg: ['cyrillic'], sr: ['cyrillic'], be: ['cyrillic'], mk: ['cyrillic'],
  el: ['greek'],
  ar: ['arabic'], fa: ['arabic'], ur: ['arabic'],
  he: ['hebrew'],
  th: ['thai'],
  hi: ['devanagari'], mr: ['devanagari'], ne: ['devanagari']
};

function scriptsOf(text: string): Set<string> {
  const found = new Set<string>();
  for (const [name, pattern] of Object.entries(SCRIPTS)) {
    if (pattern.test(text)) {
      found.add(name);
    }
  }
  return found;
}

function primary(language: string): string {
  return language.split(/[-_]/)[0]!.toLowerCase();
}

/**
 * Why an answer cannot be believed, or undefined when it can. Letters of
 * another script are allowed only where the original carried them: a name
 * written in kanji inside a Spanish line stays in kanji.
 */
export function accept(asked: string[], answered: string[], to: string): string | undefined {
  if (answered.length !== asked.length) {
    return `the translator returned ${answered.length} of ${asked.length} lines`;
  }
  const own = OWN[primary(to)] ?? ['latin'];
  for (let i = 0; i < asked.length; i++) {
    const answer = answered[i]!.trim();
    if (answer === '') {
      return `line ${i + 1} came back empty`;
    }
    const scripts = scriptsOf(answer);
    if (!own.some(script => scripts.has(script))) {
      return `line ${i + 1} is not in the script of ${to}`;
    }
    const carried = scriptsOf(asked[i]!);
    for (const script of scripts) {
      if (!own.includes(script) && !carried.has(script)) {
        return `line ${i + 1} is not in the script of ${to}`;
      }
    }
  }
  return undefined;
}

/** Words alone: no case, punctuation or spacing. */
function words(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();
}

/** The layer: each position that was asked, unless the answer says the same as the original. */
export function layerFrom(lines: string[], made: Plan, answered: string[], language: string, provider: string): Layer {
  const out: LayerLine[] = [];
  made.slots.forEach((slot, line) => {
    if (slot === undefined) {
      return;
    }
    const text = answered[slot]!.trim();
    if (words(text) === words(lines[line]!)) {
      return;
    }
    out.push({ line, text });
  });
  return { kind: 'translation', language, provider, lines: out };
}
