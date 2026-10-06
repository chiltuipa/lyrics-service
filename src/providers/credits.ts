/**
 * The credits some catalogues append to the lyrics: who produced, who
 * played what, who mixed, where it was recorded. They come timed like sung
 * lines, "Piano : A Name", one after another at the very end, and are not
 * lyrics.
 *
 * Only a run at the end is taken off, and a line alone only when its label
 * names a job: a sung line may well carry a colon.
 */

import { finish } from '../model/document.ts';
import type { Document } from '../model/document.ts';

/** "Label : Name" or "Label: Name", the label short. */
const SHAPE = /^([^:：]{1,48}?)\s*[:：]\s*\S.*$/;
/** A label that names a job on a recording. */
const JOB = /produc|vocal|guitar|bass|drum|piano|keyboard|synth|string|violin|cello|percussion|program|engineer|mix|master|record|arrang|compos|lyric|written|publish|copyright|studio|label|制作|编曲|混音|母带|录音|吉他|贝斯|鼓|和声|键盘|弦乐|出品|发行|监制|作词|作曲/i;

/** A closing note with no label: "Recorded at a studio", a copyright. */
const NOTE = /^(?:recorded|mixed|mastered|produced|engineered|published|arranged|written|composed|performed)\s+(?:at|by|in)\b|^[\u2117\u00a9]|^\([pc]\)\s/i;

/** The document without the run of credits its last lines carry. */
export function withoutClosingCredits(document: Document): Document {
  let kept = document.lines.length;
  let jobs = 0;
  while (kept > 0) {
    const text = (document.lines[kept - 1]?.text ?? '').trim();
    const shaped = SHAPE.exec(text);
    if (NOTE.test(text) || (shaped && JOB.test(shaped[1] ?? ''))) {
      jobs += 1;
    } else if (!shaped) {
      break;
    }
    kept -= 1;
  }
  const run = document.lines.length - kept;
  // Nothing to take off; or everything, which is then no run of credits;
  // or lines with a colon none of which names a job.
  if (run === 0 || kept === 0 || jobs === 0 || (run > 1 && jobs * 2 < run)) {
    return document;
  }
  return finish({ ...document, lines: document.lines.slice(0, kept) });
}
