/**
 * Subtitles pasted where lyrics were expected.
 *
 * Community databases carry songs whose "plain" lyrics are a subtitle file,
 * SRT or WebVTT, as somebody uploaded it: a counter, a line of times with
 * an arrow, the words, a blank line. Shown as text it is numbers and arrows
 * between the verses. Read as what it is, it is lyrics timed by line, with
 * the end of each line stated.
 */

import { SCHEMA, finish } from './document.ts';
import type { Document, Line } from './document.ts';

/** `00:00:04,560 --> 00:00:08,170`; WebVTT writes a dot and may drop the hours. */
const CUE = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
/** The fewest cues that make a text a subtitle file and not a coincidence. */
const FEWEST = 2;

function millis(hours: string | undefined, minutes: string, seconds: string, fraction: string): number {
  return ((Number(hours ?? '0') * 60 + Number(minutes)) * 60 + Number(seconds)) * 1_000 + Number(fraction.padEnd(3, '0'));
}

/** The words of a cue without the markup subtitles carry. */
function words(text: string): string {
  return text.replace(/<[^>]*>|\{\\[^}]*\}/g, '').replace(/\s+/g, ' ').trim();
}

/** The lyrics in a subtitle file, or undefined when the text is not one. */
export function subtitles(text: string): Document | undefined {
  const rows = text.replace(/\r/g, '').split('\n').map(row => row.trim());
  const lines: Line[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const cue = CUE.exec(rows[i] ?? '');
    if (!cue) {
      continue;
    }
    const said: string[] = [];
    let next = i + 1;
    while (next < rows.length && rows[next] !== '' && !CUE.test(rows[next] ?? '')) {
      said.push(rows[next] ?? '');
      next += 1;
    }
    // Without a blank line between cues, the next one's counter was read
    // as the last of these words.
    if (next < rows.length && CUE.test(rows[next] ?? '') && /^\d+$/.test(said.at(-1) ?? '')) {
      said.pop();
    }
    const sung = words(said.join(' '));
    if (sung !== '') {
      const start = millis(cue[1], cue[2] ?? '0', cue[3] ?? '0', cue[4] ?? '0');
      const end = millis(cue[5], cue[6] ?? '0', cue[7] ?? '0', cue[8] ?? '0');
      lines.push({ start_ms: start, end_ms: Math.max(end, start), text: sung });
    }
    i = next - 1;
  }
  return lines.length >= FEWEST ? finish({ schema: SCHEMA, timing: 'line', lines }) : undefined;
}
