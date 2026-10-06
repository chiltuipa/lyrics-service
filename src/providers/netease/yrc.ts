/**
 * NetEase's lyrics by word (`yrc`), and the credits it and its LRC carry.
 *
 * A `yrc` line is `[start,duration]` followed by pieces, each
 * `(start,duration,0)text`, all in milliseconds from the start of the track.
 * A piece carries the space that follows it, and punctuation comes as a
 * piece of its own right after the word it belongs to. Lines that are JSON
 * are not lyrics: they say who wrote the song.
 *
 * In a line written with spaces, a word that ends a clause ("up...") and is
 * followed by the next word with no space between them is still two words:
 * the space was left out when the line was typed. It is put back, so a
 * missing space does not pass for a word timed by syllable.
 *
 * In the LRC those same credits come as stamped lines at the very start,
 * `[00:00.000] 作词 : Somebody`, which would otherwise show as the first
 * lines sung.
 */

import { SCHEMA, finish } from '../../model/document.ts';
import type { Credit, Document, Line, Segment } from '../../model/document.ts';

const LINE = /^\[(\d+),(\d+)\](.*)$/;
const SPOKEN = /[\p{Alphabetic}\p{N}]/u;
/** A word that ends a clause: what follows it is another word. */
const CLAUSE_END = /[.,!?;:\u2026]$/;

const LYRICIST = new Set(['作词', '词', 'lyricist', 'lyrics by', 'written by']);
const COMPOSER = new Set(['作曲', '曲', 'composer', 'composed by']);
/** Labels of lines that name who made the recording, not what is sung. */
const OTHER_LABELS = new Set([
  '编曲', '制作人', '制作', '监制', '混音', '母带', '录音', '吉他', '贝斯', '鼓', '和声', '键盘', '弦乐', '出品', '出品人', '发行',
  '策划', '统筹', '封面', '配唱', '人声', '后期', 'op', 'sp', 'arranger', 'producer', 'produced by', 'arranged by', 'mixed by', 'mastered by'
]);

/**
 * The credits a line states, or undefined when it is not a line of credits.
 * A line of credits nobody keeps (the arranger, the mixer) is an empty list.
 */
export function creditsOf(text: string): Credit[] | undefined {
  const stated = /^\s*([^:：]{1,24}?)\s*[:：]\s*(\S.*)$/.exec(text);
  if (!stated) {
    return undefined;
  }
  const label = (stated[1] ?? '').toLowerCase();
  const role = LYRICIST.has(label) ? 'lyricist' : COMPOSER.has(label) ? 'composer' : undefined;
  if (!role) {
    return OTHER_LABELS.has(label) ? [] : undefined;
  }
  return (stated[2] ?? '')
    .split('/')
    .map(name => name.trim())
    .filter(name => name !== '')
    .map(name => ({ name, role }));
}

/** An LRC without its lines of credits, and the credits they stated. */
export function withoutCredits(lrc: string): { lrc: string; credits: Credit[] } {
  const credits: Credit[] = [];
  const kept = lrc.split('\n').filter(line => {
    const found = creditsOf(line.replace(/^(\s*\[[^\]]*\])+/, ''));
    if (found) {
      credits.push(...found);
    }
    return !found;
  });
  return { lrc: kept.join('\n'), credits };
}

/** The pieces of a line as segments. Punctuation joins the word before it. */
function segments(body: string): Segment[] {
  const out: Segment[] = [];
  const stamps = [...body.matchAll(/\((\d+),(\d+),-?\d+\)/g)];
  stamps.forEach((stamp, i) => {
    const from = (stamp.index ?? 0) + stamp[0].length;
    const piece = body.slice(from, stamps[i + 1]?.index ?? body.length);
    const start = Number(stamp[1]);
    const end = start + Number(stamp[2]);
    const text = piece.trim();
    const previous = out.at(-1);
    if (previous && /^\s/.test(piece)) {
      previous.space_after = true;
    }
    if (text === '') {
      if (previous && /\s/.test(piece)) {
        previous.space_after = true;
      }
      return;
    }
    if (previous && !previous.space_after && !SPOKEN.test(text)) {
      previous.text += text;
      previous.end_ms = Math.max(end, previous.start_ms);
      previous.space_after = /\s$/.test(piece);
      return;
    }
    out.push({ text, start_ms: start, end_ms: end, space_after: /\s$/.test(piece) });
  });
  const last = out.at(-1);
  if (last) {
    last.space_after = false;
  }
  if (out.some(segment => segment.space_after)) {
    for (const segment of out.slice(0, -1)) {
      if (CLAUSE_END.test(segment.text)) {
        segment.space_after = true;
      }
    }
  }
  return out;
}

/** The document for a `yrc` text, or undefined when it has no timed line. */
export function yrc(text: string): Document | undefined {
  const lines: Line[] = [];
  const credits: Credit[] = [];
  for (const raw of text.split('\n')) {
    const row = raw.trim();
    if (row.startsWith('{')) {
      try {
        const pieces = (JSON.parse(row) as { c?: Array<{ tx?: unknown }> }).c ?? [];
        credits.push(...(creditsOf(pieces.map(p => (typeof p.tx === 'string' ? p.tx : '')).join('')) ?? []));
      } catch {
        // A line that is neither lyrics nor credits says nothing.
      }
      continue;
    }
    const stamped = LINE.exec(row);
    if (!stamped) {
      continue;
    }
    const start = Number(stamped[1]);
    const body = stamped[3] ?? '';
    const timed = segments(body);
    const whole = body.replace(/\(\d+,\d+,-?\d+\)/g, '').trim();
    if (timed.length === 0 && whole === '') {
      continue;
    }
    // The credits also come stamped like sung lines, word by word: "作曲 :
    // Somebody" at second zero. They are credits all the same.
    const stated = creditsOf(whole);
    if (stated) {
      credits.push(...stated);
      continue;
    }
    const line: Line = { start_ms: start, end_ms: start + Number(stamped[2]), text: whole };
    if (timed.length > 0) {
      line.segments = timed;
    }
    lines.push(line);
  }
  if (lines.length === 0) {
    return undefined;
  }
  return finish({ schema: SCHEMA, timing: 'line', lines, ...(credits.length > 0 ? { credits } : {}) });
}
