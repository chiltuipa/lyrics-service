/**
 * Lyrics translated by a Claude model, one song per request.
 *
 * The lines go numbered, with the whole song in view, and come back
 * numbered: that is what keeps one translation per line. An answer in
 * another shape is asked for once more, with what was wrong; a second one
 * means these lines have no translation here. The model itself is behind
 * `Model`, so the prompt and the checks run against a scripted one.
 */

import { accept } from './gate.ts';
import { failed } from './translator.ts';
import type { Answer, Job, Translator } from './translator.ts';

/** The version of the prompt, kept with every translation it produced. */
export const PROMPT_VERSION = 1;

export interface Prompt {
  system: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
}

/** One completion. Rejects with `ModelError` when the model could not be asked. */
export interface Model {
  complete(prompt: Prompt, signal: AbortSignal): Promise<{ text: string; refused: boolean }>;
}

/** The model could not be asked, and how long to leave it alone. */
export class ModelError extends Error {
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

function system(job: Job): string {
  const from = job.from ? ` from ${job.from}` : '';
  return [
    'You translate song lyrics for a music player that shows each translated line under the original one.',
    `Translate into ${job.to}${from}.`,
    'Answer with exactly one line per numbered line, keeping its number: "1. ...", "2. ...". Never merge, split, reorder, add or leave out lines.',
    'Translate the meaning of each line in the context of the whole song. Keep names and untranslatable interjections as they are.',
    'Write nothing else: no title, no notes, no quotation marks around the lines.'
  ].join('\n');
}

function numbered(lines: string[]): string {
  return lines.map((line, i) => `${i + 1}. ${line}`).join('\n');
}

function song(job: Job): string {
  const name = job.title ? (job.artist ? `${job.title} by ${job.artist}` : job.title) : undefined;
  return name ? `Song: ${name}\n\n${numbered(job.lines)}` : numbered(job.lines);
}

const NUMBERED = /^\s*(\d+)[.):]\s*(.*?)\s*$/;

/** The lines by their numbers, or why the text is not that. */
function read(text: string, count: number): { lines: string[] } | { wrong: string } {
  const lines = new Map<number, string>();
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') {
      continue;
    }
    const match = NUMBERED.exec(raw);
    if (!match) {
      return { wrong: 'a line without its number' };
    }
    const number = Number(match[1]);
    if (lines.has(number)) {
      return { wrong: `line ${number} twice` };
    }
    lines.set(number, match[2]!);
  }
  if (lines.size !== count || [...lines.keys()].some(n => n < 1 || n > count)) {
    return { wrong: `${lines.size} of ${count} lines` };
  }
  return { lines: Array.from({ length: count }, (_, i) => lines.get(i + 1)!) };
}

export class Claude implements Translator {
  readonly id = 'claude';
  readonly model: string;
  private readonly client: Model | undefined;

  constructor(client: Model | undefined, model: string) {
    this.client = client;
    this.model = model;
  }

  configured(): boolean {
    return this.client !== undefined;
  }

  async translate(job: Job, signal: AbortSignal): Promise<Answer> {
    if (!this.client) {
      return failed('the translator has no key');
    }
    const prompt: Prompt = { system: system(job), messages: [{ role: 'user', content: song(job) }] };
    for (let attempt = 0; attempt < 2; attempt++) {
      let text: string;
      try {
        const completion = await this.client.complete(prompt, signal);
        if (completion.refused) {
          return { status: 'none' };
        }
        text = completion.text;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failed(message, error instanceof ModelError ? error.retryAfterMs : undefined);
      }
      const got = read(text, job.lines.length);
      const wrong = 'wrong' in got ? got.wrong : accept(job.lines, got.lines, job.to);
      if (wrong === undefined && 'lines' in got) {
        return { status: 'found', lines: got.lines };
      }
      prompt.messages.push(
        { role: 'assistant', content: text },
        { role: 'user', content: `That answer had ${wrong}. Answer again with exactly ${job.lines.length} numbered lines, one for each line asked, in ${job.to}, and nothing else.` }
      );
    }
    return { status: 'none' };
  }
}
