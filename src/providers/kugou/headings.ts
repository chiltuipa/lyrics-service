/**
 * The lines some catalogues put before the lyrics: the song's name with its
 * artist, timed from second zero, and who wrote and composed it. They are
 * not sung, so they are not lyric lines; the credits they carry are kept as
 * credits.
 *
 * Kugou and QQ Music serve lyrics of the same lineage, with the same
 * headings, so both providers use this.
 */

import { fold } from '../../matching/judge.ts';
import { finish } from '../../model/document.ts';
import type { Credit, Document } from '../../model/document.ts';

/** The most leading lines looked at. */
const MAX_HEADINGS = 8;

const CREDITS: Array<[RegExp, Credit['role']]> = [
  [/^(?:作词|词|lyrics by|written by|lyricist)\s*[:：]\s*(.+)$/i, 'lyricist'],
  [/^(?:作曲|曲|composed by|composer)\s*[:：]\s*(.+)$/i, 'composer']
];
/** Credits of other kinds: left out, and nobody is credited for them. */
const OTHER = /^(?:编曲|制作人|监制|和声|录音|混音|母带|出品|发行|arranged by|produced by|producer|mixed by|mastered by)\s*[:：]/i;

/**
 * The document without the headings its first lines carry. `names` are the
 * title and artist the lyrics are said to be for.
 */
export function withoutHeadings(document: Document, names: { title?: string | undefined; artist?: string | undefined }): Document {
  const title = fold(names.title ?? document.title ?? '');
  const artist = fold(names.artist ?? document.artist ?? '');
  const credits: Credit[] = [];
  let dropped = 0;
  for (const line of document.lines.slice(0, MAX_HEADINGS)) {
    const text = line.text.trim();
    const folded = fold(text);
    const naming = title !== '' && artist !== '' && folded.includes(title) && folded.includes(artist);
    const credit = CREDITS.map(([shape, role]) => ({ match: shape.exec(text), role })).find(c => c.match);
    if (credit?.match?.[1]) {
      for (const name of credit.match[1].split(/[/、,，]/)) {
        if (name.trim() !== '') {
          credits.push(credit.role === undefined ? { name: name.trim() } : { name: name.trim(), role: credit.role });
        }
      }
    } else if (!naming && !OTHER.test(text)) {
      break;
    }
    dropped += 1;
  }
  if (dropped === 0 || dropped === document.lines.length) {
    return document;
  }
  // Layers point at lines by position: they move up with them.
  const layers = (document.layers ?? []).map(layer => ({
    ...layer,
    lines: layer.lines.filter(l => l.line >= dropped).map(l => ({ ...l, line: l.line - dropped }))
  }));
  return finish({ ...document, lines: document.lines.slice(dropped), layers, credits: [...(document.credits ?? []), ...credits] });
}
