/**
 * One shape for a track's lyrics, whoever supplied them.
 *
 * This is the document Chilpa keeps and draws (its `chilpa-lyrics` model),
 * field for field: the JSON this service answers with is read there without
 * a translation step. Three rules hold it:
 *
 * - It keeps what the provider said and nothing it did not. An end time
 *   nobody stated is left out, never invented.
 * - No sentinel values. Unknown is an absent field, never zero.
 * - What only the screen needs (gaps, progress) is derived there, not stored.
 */

/** The version of this shape. */
export const SCHEMA = 1;

/** How finely a document follows the music, from least to most. */
export type Timing = 'unsynced' | 'line' | 'word' | 'syllable';

const ORDER: Record<Timing, number> = { unsynced: 0, line: 1, word: 2, syllable: 3 };

/** A timing as a number that can be compared. */
export function level(timing: Timing): number {
  return ORDER[timing];
}

export function isTiming(value: unknown): value is Timing {
  return typeof value === 'string' && value in ORDER;
}

export interface Agent {
  kind: 'person' | 'group' | 'other';
  name?: string;
}

/** A word or a syllable: whatever unit the provider timed. */
export interface Segment {
  /** Without the space around it; `space_after` says whether one follows. */
  text: string;
  start_ms: number;
  end_ms?: number;
  /** False when the next segment continues this word. */
  space_after: boolean;
  /** Sung by the backing voices, not the lead. */
  background?: boolean;
}

/** One line as it is shown. */
export interface Line {
  /** Absent only in unsynced documents. */
  start_ms?: number;
  /** Absent when the provider did not say when the line ends. */
  end_ms?: number;
  /** Position in `Document.agents`. */
  agent?: number;
  section?: string;
  /** The lead vocal, as displayed and copied. */
  text: string;
  /** A backing vocal that has no timing of its own. */
  background?: string;
  segments?: Segment[];
}

export interface LayerLine {
  /** Position in `Document.lines`. */
  line: number;
  text: string;
  segments?: Segment[];
}

/** Lines in another language or another script, laid over the document. */
export interface Layer {
  kind: 'translation' | 'romanization';
  language: string;
  provider?: string;
  lines: LayerLine[];
}

export interface Credit {
  name: string;
  role?: 'lyricist' | 'composer' | 'songwriter';
}

/** What a set of lyrics says it is for. */
export interface Claim {
  title?: string;
  artist?: string;
  album?: string;
  duration_ms?: number;
  isrc?: string;
}

/** Who gave a document, and the recording they gave it for. */
export interface Source {
  /** The provider's id inside this service. */
  provider: string;
  /** What a screen shows. */
  name: string;
  claim?: Claim;
  /** Opaque text identity, for rejecting this result for this recording. */
  result_id?: string;
}

/** A track's lyrics. */
export interface Document {
  schema: number;
  /** The finest timing any line reaches, read from the lines by `finish`. */
  timing: Timing;
  language?: string;
  /** The length of the audio the timings were made against, when stated. */
  duration_ms?: number;
  title?: string;
  artist?: string;
  agents?: Agent[];
  lines: Line[];
  layers?: Layer[];
  credits?: Credit[];
  source?: Source;
}

/** A whole number of milliseconds, never negative. */
export function millis(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.min(Math.round(value), 0xffff_ffff);
}

export function isEmpty(document: Document): boolean {
  return document.lines.every(line => line.text.trim() === '' && (line.segments?.length ?? 0) === 0);
}

/** Rebuilds the text of some segments with the spaces they declare. */
function join(segments: Segment[]): string {
  let text = '';
  let pendingSpace = false;
  for (const segment of segments) {
    if (pendingSpace && text !== '') {
      text += ' ';
    }
    text += segment.text;
    pendingSpace = segment.space_after;
  }
  return text;
}

/**
 * The finest timing of some lines.
 *
 * Segments that split a word mean syllables, but only in a line written with
 * spaces: in Japanese or Chinese every character is its own segment with no
 * space after it, and that is word timing.
 */
function timingOf(lines: Line[]): Timing {
  let timing: Timing = 'unsynced';
  for (const line of lines) {
    const segments = line.segments ?? [];
    let here: Timing;
    if (segments.length === 0) {
      here = line.start_ms !== undefined ? 'line' : 'unsynced';
    } else {
      const lead = segments.filter(s => !s.background);
      const splitsAWord = lead.slice(0, -1).some(s => !s.space_after);
      here = line.text.includes(' ') && splitsAWord ? 'syllable' : 'word';
    }
    if (level(here) > level(timing)) {
      timing = here;
    }
  }
  return timing;
}

function cleanSegment(segment: Segment): Segment {
  // Field order follows Chilpa's model, so both sides print the same JSON.
  return {
    text: segment.text,
    start_ms: segment.start_ms,
    ...(segment.end_ms !== undefined ? { end_ms: segment.end_ms } : {}),
    space_after: segment.space_after,
    ...(segment.background ? { background: true } : {})
  };
}

function cleanLine(line: Line): Line {
  return {
    ...(line.start_ms !== undefined ? { start_ms: line.start_ms } : {}),
    ...(line.end_ms !== undefined ? { end_ms: line.end_ms } : {}),
    ...(line.agent !== undefined ? { agent: line.agent } : {}),
    ...(line.section !== undefined ? { section: line.section } : {}),
    text: line.text,
    ...(line.background !== undefined ? { background: line.background } : {}),
    ...(line.segments && line.segments.length > 0 ? { segments: line.segments.map(cleanSegment) } : {})
  };
}

/**
 * Puts a document that came from anywhere into the shape Chilpa can trust.
 * The same steps, in the same order, as `Document::finish` there:
 *
 * - A line or a segment that ends before it starts is closed at its start.
 * - Segments and timed lines are put in order of start. Lines that overlap
 *   stay overlapping: two voices may sing at once.
 * - A line's text is rebuilt from its lead segments, so what is highlighted
 *   and what is copied are the same words.
 * - Unsynced means no line has a start, never "every line starts at 0".
 * - The timing is read from the lines, not from anyone's claim.
 * - Layers that point past the last line are dropped.
 */
export function finish(input: Document): Document {
  let lines: Line[] = input.lines.map(line => ({ ...line, segments: (line.segments ?? []).map(s => ({ ...s })) }));
  for (const line of lines) {
    const segments = line.segments ?? [];
    for (const segment of segments) {
      if (segment.end_ms !== undefined) {
        segment.end_ms = Math.max(segment.end_ms, segment.start_ms);
      }
    }
    segments.sort((a, b) => a.start_ms - b.start_ms);
    if (line.start_ms === undefined && segments[0]) {
      line.start_ms = segments[0].start_ms;
    }
    if (line.start_ms !== undefined && line.end_ms !== undefined) {
      line.end_ms = Math.max(line.end_ms, line.start_ms);
    }
    const lead = segments.filter(s => !s.background);
    if (lead.length > 0) {
      line.text = join(lead);
      const backing = segments.filter(s => s.background);
      if (backing.length > 0) {
        line.background = join(backing);
      }
    }
  }
  const timed = lines.some(line => line.start_ms !== undefined);
  if (timed) {
    // A line without a time inside timed lyrics cannot be placed.
    lines = lines.filter(line => line.start_ms !== undefined);
    lines.sort((a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0));
  }
  if (timed && lines.length > 1 && lines.every(line => line.start_ms === 0)) {
    for (const line of lines) {
      delete line.start_ms;
      delete line.end_ms;
      line.segments = [];
    }
  }
  const layers = (input.layers ?? [])
    .map(layer => ({ ...layer, lines: layer.lines.filter(l => l.line < lines.length) }))
    .filter(layer => layer.lines.length > 0);

  const cleaned = lines.map(cleanLine);
  return {
    schema: SCHEMA,
    timing: timingOf(cleaned),
    ...(input.language !== undefined ? { language: input.language } : {}),
    ...(input.duration_ms !== undefined ? { duration_ms: input.duration_ms } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.artist !== undefined ? { artist: input.artist } : {}),
    ...(input.agents && input.agents.length > 0 ? { agents: input.agents } : {}),
    lines: cleaned,
    ...(layers.length > 0 ? { layers } : {}),
    ...(input.credits && input.credits.length > 0 ? { credits: input.credits } : {}),
    ...(input.source !== undefined ? { source: input.source } : {})
  };
}

/** Unsynced lyrics from text, one line each, empty lines left out. */
export function plain(text: string): Document {
  const lines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .map(line => ({ text: line }));
  return finish({ schema: SCHEMA, timing: 'unsynced', lines });
}
