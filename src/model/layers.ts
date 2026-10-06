/**
 * Translations and romanizations, laid over a document.
 *
 * Providers that have them send a second LRC whose lines carry the same
 * stamps as the original. A layer keeps, for each of its lines, the position
 * of the line it belongs to in the document; a line of the layer that has no
 * line to sit on is left out.
 */

import type { Document, Layer, LayerLine } from './document.ts';
import { parseLrc } from './lrc.ts';

/** How far apart two stamps may be and still be the same line. */
const SAME_LINE_MS = 30;

/**
 * A layer from LRC text timed like the document. Undefined when nothing in
 * it lands on a line. The document must already be finished: positions are
 * those of its lines in their final order.
 */
export function layerFromLrc(document: Document, kind: Layer['kind'], language: string, lrc: string, provider?: string): Layer | undefined {
  const other = parseLrc(lrc);
  const lines: LayerLine[] = [];
  const taken = new Set<number>();
  for (const line of other.lines) {
    const text = line.text.trim();
    if (line.start_ms === undefined || text === '') {
      continue;
    }
    let found = -1;
    let nearest = SAME_LINE_MS + 1;
    document.lines.forEach((own, index) => {
      if (own.start_ms === undefined || taken.has(index)) {
        return;
      }
      const distance = Math.abs(own.start_ms - (line.start_ms ?? 0));
      if (distance < nearest) {
        nearest = distance;
        found = index;
      }
    });
    if (found >= 0) {
      taken.add(found);
      lines.push({ line: found, text });
    }
  }
  if (lines.length === 0) {
    return undefined;
  }
  lines.sort((a, b) => a.line - b.line);
  return provider === undefined ? { kind, language, lines } : { kind, language, provider, lines };
}

/** The document with one more layer. */
export function withLayer(document: Document, layer: Layer | undefined): Document {
  return layer ? { ...document, layers: [...(document.layers ?? []), layer] } : document;
}
