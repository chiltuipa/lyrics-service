/**
 * TTML lyrics: lines, words and syllables in XML. A port of Chilpa's own
 * reader, rule for rule, so a TTML file becomes the same document on both
 * sides.
 *
 * The W3C timed-text format, as lyrics databases write it: one `<p>` per
 * line, one `<span>` per word or syllable, singers declared in the head,
 * backing vocals as a span with the role `x-bg`, and translations either in
 * the head (keyed by line) or as spans with the role `x-translation`.
 *
 * Elements and attributes are matched by local name: producers disagree on
 * prefixes and namespaces, and a lyric is not worth refusing over one.
 *
 * - Whitespace between spans is the space between words. Two spans with
 *   nothing between them are one word split in syllables.
 * - A file without a single time is still lyrics, unsynced.
 * - Every time expression: `12.5`, `12.5s`, `1500ms`, `1:02.5` and
 *   `00:01:02.5`.
 */

import { SCHEMA, finish } from './document.ts';
import type { Agent, Credit, Document, Layer, LayerLine, Line, Segment } from './document.ts';

// A reader of XML that is enough for TTML: elements, attributes, text,
// entities, CDATA. Comments, declarations and processing instructions are
// skipped. What is not well formed is not read at all.

interface Element {
  /** The name without its prefix. */
  name: string;
  /** Attributes by local name, in the order written. */
  attributes: Array<[string, string]>;
  children: Array<Element | string>;
  parent?: Element;
}

const local = (name: string) => name.slice(name.indexOf(':') + 1);

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescape(text: string): string {
  if (!text.includes('&')) {
    return text;
  }
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[body] ?? whole;
  });
}

/** An opening tag, read where `lastIndex` points. */
const OPENING = /<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;

/** The root element, or undefined when the text is not well-formed XML. */
function parseXml(text: string): Element | undefined {
  let root: Element | undefined;
  let open: Element | undefined;
  let at = 0;
  const say = (words: string) => {
    if (open) {
      const last = open.children.at(-1);
      // Text and CDATA next to each other are one run of text.
      if (typeof last === 'string') {
        open.children[open.children.length - 1] = last + words;
      } else {
        open.children.push(words);
      }
    } else if (words.trim() !== '') {
      throw new Error('text outside the root');
    }
  };
  try {
    while (at < text.length) {
      const lt = text.indexOf('<', at);
      if (lt < 0) {
        say(unescape(text.slice(at)));
        break;
      }
      if (lt > at) {
        say(unescape(text.slice(at, lt)));
      }
      const skip = (opening: string, closing: string): boolean => {
        if (!text.startsWith(opening, lt)) {
          return false;
        }
        const end = text.indexOf(closing, lt + opening.length);
        if (end < 0) {
          throw new Error('unterminated');
        }
        if (opening === '<![CDATA[') {
          say(text.slice(lt + opening.length, end));
        }
        at = end + closing.length;
        return true;
      };
      if (skip('<!--', '-->') || skip('<![CDATA[', ']]>') || skip('<?', '?>') || skip('<!', '>')) {
        continue;
      }
      const gt = text.indexOf('>', lt);
      if (gt < 0) {
        throw new Error('unterminated');
      }
      if (text[lt + 1] === '/') {
        if (!open || text.slice(lt + 2, gt).trim() !== (open as Element & { raw: string }).raw) {
          throw new Error('mismatched');
        }
        open = open.parent;
        at = gt + 1;
        continue;
      }
      // An opening tag. A `>` inside a quoted value does not end it.
      OPENING.lastIndex = lt;
      const tag = OPENING.exec(text);
      if (!tag) {
        throw new Error('not a tag');
      }
      const raw = tag[1] ?? '';
      const element: Element & { raw: string } = { name: local(raw), raw, attributes: [], children: [] };
      for (const pair of (tag[2] ?? '').matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        // A namespace declaration is not an attribute of the element.
        if (pair[1] !== 'xmlns' && !pair[1]?.startsWith('xmlns:')) {
          element.attributes.push([local(pair[1] ?? ''), unescape(pair[2] ?? pair[3] ?? '')]);
        }
      }
      if (open) {
        element.parent = open;
        open.children.push(element);
      } else if (root) {
        throw new Error('two roots');
      } else {
        root = element;
      }
      if (tag[3] !== '/') {
        open = element;
      }
      at = lt + tag[0].length;
    }
  } catch {
    return undefined;
  }
  return open ? undefined : root;
}

const isElement = (node: Element | string): node is Element => typeof node !== 'string';
const elements = (node: Element) => node.children.filter(isElement);

/** Every element under a node, in the order written. */
function descendants(node: Element, into: Element[] = []): Element[] {
  for (const child of node.children) {
    if (isElement(child)) {
      into.push(child);
      descendants(child, into);
    }
  }
  return into;
}

function attribute(node: Element, name: string): string | undefined {
  return node.attributes.find(([key]) => key === name)?.[1];
}

/** All the text under an element, as written. */
function textOf(node: Element): string {
  return node.children.map(child => (isElement(child) ? textOf(child) : child)).join('');
}

const squeeze = (text: string) => text.split(/\s+/).filter(Boolean).join(' ');

function gather(node: Element): string {
  let out = '';
  for (const child of node.children) {
    if (!isElement(child)) {
      out += child;
    } else if (['x-translation', 'x-roman', 'x-bg'].includes(attribute(child, 'role') ?? '')) {
      continue;
    } else {
      out += child.name === 'br' ? ' ' : gather(child);
    }
  }
  return out;
}

/**
 * The lead text of an element: its words without translations or backing
 * vocals, with runs of whitespace made one space.
 */
const plainText = (node: Element) => squeeze(gather(node));

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** A TTML time expression in milliseconds. */
export function time(expression: string): number | undefined {
  const s = expression.trim();
  const seconds = (v: string): number | undefined => {
    const x = NUMBER.test(v) ? Number(v) : Number.NaN;
    return Number.isFinite(x) && x >= 0 ? x : undefined;
  };
  const whole = (v: string): number | undefined => (/^\+?\d+$/.test(v) ? Number(v) : undefined);
  let total: number | undefined;
  if (s.endsWith('ms')) {
    const v = seconds(s.slice(0, -2));
    total = v === undefined ? undefined : v / 1_000;
  } else if (s.endsWith('s')) {
    total = seconds(s.slice(0, -1));
  } else if (s.endsWith('m')) {
    const v = seconds(s.slice(0, -1));
    total = v === undefined ? undefined : v * 60;
  } else if (s.endsWith('h')) {
    const v = seconds(s.slice(0, -1));
    total = v === undefined ? undefined : v * 3_600;
  } else {
    const parts = s.split(':');
    const last = seconds(parts.at(-1) ?? '');
    const before = parts.slice(0, -1).map(whole);
    if (parts.length > 3 || last === undefined || before.includes(undefined)) {
      return undefined;
    }
    total = last + (before.at(-1) ?? 0) * 60 + (parts.length === 3 ? (before[0] ?? 0) * 3_600 : 0);
  }
  if (total === undefined) {
    return undefined;
  }
  const ms = Math.round(total * 1_000);
  return ms <= 0xffff_ffff ? ms : undefined;
}

const timeOf = (node: Element, name: string) => {
  const stated = attribute(node, name);
  return stated === undefined ? undefined : time(stated);
};

type Inline = [Layer['kind'], string, string];

function hasTimedSpan(node: Element): boolean {
  for (const inner of node.children) {
    if (isElement(inner) && ((inner.name === 'span' && attribute(inner, 'begin') !== undefined) || hasTimedSpan(inner))) {
      return true;
    }
  }
  return false;
}

/** The timed pieces of a line, in order, and the translations it carries. */
function collect(node: Element, background: boolean, segments: Segment[], layers: Inline[]): void {
  for (const child of node.children) {
    if (!isElement(child)) {
      const last = segments.at(-1);
      if (last && /\s/.test(child)) {
        last.space_after = true;
      }
      continue;
    }
    if (child.name !== 'span') {
      continue;
    }
    const role = attribute(child, 'role') ?? '';
    const language = attribute(child, 'lang') ?? 'und';
    if (role === 'x-translation' || role === 'x-roman') {
      layers.push([role === 'x-translation' ? 'translation' : 'romanization', language, plainText(child)]);
      continue;
    }
    const behind = background || role === 'x-bg';
    const start = timeOf(child, 'begin');
    if (start === undefined || hasTimedSpan(child)) {
      collect(child, behind, segments, layers);
      continue;
    }
    const raw = textOf(child);
    const words = raw.trim();
    if (words === '') {
      continue;
    }
    const last = segments.at(-1);
    if (last) {
      last.space_after ||= /^\s/.test(raw);
    }
    const segment: Segment = { text: words, start_ms: start, space_after: /\s$/.test(raw) };
    const end = timeOf(child, 'end');
    if (end !== undefined) {
      segment.end_ms = end;
    }
    if (behind) {
      segment.background = true;
    }
    segments.push(segment);
  }
}

/** Translations and transliterations that live in the head, keyed by line. */
function keyedLayers(all: Element[], keys: Map<string, number>): Layer[] {
  const layers: Layer[] = [];
  for (const [group, kind] of [['translation', 'translation'], ['transliteration', 'romanization']] as const) {
    for (const node of all) {
      if (node.name !== group) {
        continue;
      }
      const lines: LayerLine[] = [];
      for (const text of elements(node).filter(n => n.name === 'text')) {
        const line = keys.get(attribute(text, 'for') ?? '');
        if (line === undefined) {
          continue;
        }
        const segments: Segment[] = [];
        collect(text, false, segments, []);
        const last = segments.at(-1);
        if (last) {
          last.space_after = false;
        }
        const words = plainText(text);
        if (words !== '') {
          lines.push(segments.length > 0 ? { line, text: words, segments } : { line, text: words });
        }
      }
      if (lines.length > 0) {
        layers.push({ kind, language: attribute(node, 'lang') ?? 'und', lines });
      }
    }
  }
  return layers;
}

/** The part of the song a line belongs to, from it or from its `<div>`. */
function sectionOf(p: Element): string | undefined {
  for (let node: Element | undefined = p; node; node = node.parent) {
    const part = attribute(node, 'songPart') ?? attribute(node, 'song-part');
    if (part !== undefined) {
      return part;
    }
  }
  return undefined;
}

/** Reads TTML lyrics. Undefined when it is not XML or has no `<tt>` root. */
export function parseTtml(text: string): Document | undefined {
  const root = parseXml(text);
  if (!root || root.name !== 'tt') {
    return undefined;
  }
  const doc: Document = { schema: SCHEMA, timing: 'unsynced', lines: [] };
  const language = attribute(root, 'lang');
  if (language !== undefined) {
    doc.language = language;
  }

  const all = descendants(root);
  const agents = new Map<string, number>();
  const sung: Agent[] = [];
  const credits: Credit[] = [];
  for (const node of all) {
    if (node.name === 'agent') {
      const id = attribute(node, 'id');
      if (id === undefined) {
        continue;
      }
      const type = attribute(node, 'type');
      const named = elements(node).find(n => n.name === 'name');
      const name = named ? textOf(named).trim() : '';
      agents.set(id, sung.length);
      sung.push({ kind: type === 'group' ? 'group' : type === 'other' ? 'other' : 'person', ...(name !== '' ? { name } : {}) });
    }
  }
  for (const node of all) {
    if (node.name === 'songwriter') {
      const name = textOf(node).trim();
      if (name !== '') {
        credits.push({ name, role: 'songwriter' });
      }
    }
  }
  doc.agents = sung;
  doc.credits = credits;

  const body = elements(root).find(n => n.name === 'body');
  if (!body) {
    return finish(doc);
  }
  const length = timeOf(body, 'dur');
  if (length !== undefined) {
    doc.duration_ms = length;
  }

  const keys = new Map<string, number>();
  const inline: Layer[] = [];
  for (const p of descendants(body)) {
    if (p.name !== 'p') {
      continue;
    }
    const index = doc.lines.length;
    const line: Line & { segments: Segment[] } = { text: '', segments: [] };
    const start = timeOf(p, 'begin');
    const end = timeOf(p, 'end');
    const agent = agents.get(attribute(p, 'agent') ?? '');
    const section = sectionOf(p);
    if (start !== undefined) line.start_ms = start;
    if (end !== undefined) line.end_ms = end;
    if (agent !== undefined) line.agent = agent;
    if (section !== undefined) line.section = section;
    const layers: Inline[] = [];
    collect(p, false, line.segments, layers);
    if (line.segments.length === 0) {
      line.text = plainText(p);
    }
    const last = line.segments.at(-1);
    if (last) {
      last.space_after = false;
    }
    if (line.text.trim() === '' && line.segments.length === 0) {
      continue;
    }
    const key = attribute(p, 'key');
    if (key !== undefined) {
      keys.set(key, index);
    }
    for (const [kind, spoken, words] of layers) {
      let layer = inline.find(l => l.kind === kind && l.language === spoken);
      if (!layer) {
        layer = { kind, language: spoken, lines: [] };
        inline.push(layer);
      }
      layer.lines.push({ line: index, text: words });
    }
    doc.lines.push(line);
  }
  doc.layers = [...inline, ...keyedLayers(all, keys)];
  return finish(doc);
}
