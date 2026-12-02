// The HTML of a mail as plain text, laid out as a reader sees it: a line for each paragraph, an
// empty one for an empty paragraph, "- " and "1. " before list items, "> " before quoted lines,
// and the address after a link whose text does not show it. Used to show mail as plain text and
// for drafts written as plain text. One pass from left to right without a DOM, so the core can
// use it too, and broken HTML cannot make it slow.

const MAX_HTML = 2_000_000;
// Blocks nested deeper than this are read as if they were not there.
const MAX_DEPTH = 100;
// The line Outlook writes above an earlier message in plain text.
export const QUOTE_LINE = '_'.repeat(32);

// Elements whose content the reader never sees.
const HIDDEN = new Set(['script', 'style', 'head', 'title', 'template', 'noscript', 'xml']);
// Elements that stand on lines of their own.
const BLOCKS = new Set(
  'address article aside blockquote caption center dd div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody tfoot thead tr ul'.split(
    ' ',
  ),
);
// Blocks that leave an empty line when they hold nothing, like an empty paragraph.
const LINES = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  zwnj: '',
  zwj: '',
  shy: '',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  sect: '\u00a7',
  para: '\u00b6',
  deg: '\u00b0',
  plusmn: '\u00b1',
  times: '\u00d7',
  divide: '\u00f7',
  micro: '\u00b5',
  middot: '\u00b7',
  bull: '\u2022',
  hellip: '\u2026',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  sbquo: '\u201a',
  ldquo: '\u201c',
  rdquo: '\u201d',
  bdquo: '\u201e',
  laquo: '\u00ab',
  raquo: '\u00bb',
  lsaquo: '\u2039',
  rsaquo: '\u203a',
  iexcl: '\u00a1',
  iquest: '\u00bf',
  frac12: '\u00bd',
  frac14: '\u00bc',
  frac34: '\u00be',
  sup1: '\u00b9',
  sup2: '\u00b2',
  sup3: '\u00b3',
  larr: '\u2190',
  rarr: '\u2192',
  uarr: '\u2191',
  darr: '\u2193',
  harr: '\u2194',
  szlig: '\u00df',
  aelig: '\u00e6',
  AElig: '\u00c6',
  oelig: '\u0153',
  OElig: '\u0152',
  oslash: '\u00f8',
  Oslash: '\u00d8',
  eth: '\u00f0',
  ETH: '\u00d0',
  thorn: '\u00fe',
  THORN: '\u00de',
};
// Letters with a mark, like &auml;: the letter, and the mark that joins it.
const MARKS: Record<string, string> = {
  acute: '\u0301',
  grave: '\u0300',
  circ: '\u0302',
  uml: '\u0308',
  tilde: '\u0303',
  ring: '\u030a',
  cedil: '\u0327',
  caron: '\u030c',
  macr: '\u0304',
};
const MARKED_LETTER = /^([a-zA-Z])(acute|grave|circ|uml|tilde|ring|cedil|caron|macr)$/;
// Browsers read the numbers 128 to 159 as the signs of Windows-1252, as old mail programs meant.
const WINDOWS_1252 =
  '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f' +
  '\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';

function decodeEntity(entity: string, name: string): string {
  if (name.startsWith('#')) {
    const hex = name[1] === 'x' || name[1] === 'X';
    const code = parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252[code - 0x80]!;
    const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : '\ufffd';
  }
  const known = NAMED[name];
  if (known !== undefined) return known;
  const marked = MARKED_LETTER.exec(name);
  if (marked) return (marked[1]! + MARKS[marked[2]!]!).normalize('NFC');
  return entity;
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/gi, (entity, name) =>
    decodeEntity(entity, name as string),
  );
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  if (!match) return null;
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? '').trim();
}

// Where a link goes, as it is shown after its text. Only addresses a reader can use.
function linkTarget(href: string | null): string | null {
  if (!href) return null;
  if (/^mailto:/i.test(href)) return href.slice(7).split('?')[0]!;
  return /^https?:\/\//i.test(href) ? href : null;
}

// Where a tag ends: at the first ">" outside quoted values. A quote left open does not swallow
// the rest of the mail: after a while the first ">" counts.
function tagEnd(html: string, from: number): number {
  const limit = Math.min(html.length, from + 4096);
  let quote: string | null = null;
  for (let at = from; at < limit; at++) {
    const sign = html[at];
    if (quote) {
      if (sign === quote) quote = null;
    } else if (sign === '"' || sign === "'") {
      if (html[at - 1] === '=' || /=\s*$/.test(html.slice(Math.max(from, at - 8), at)))
        quote = sign;
    } else if (sign === '>') {
      return at;
    }
  }
  return html.indexOf('>', from);
}

interface List {
  ordered: boolean;
  next: number;
}

class Layout {
  private readonly lines: string[] = [];
  private line = '';
  private hasText = false;
  private space = false;
  // Counts what was written, so a block can tell whether it held anything.
  written = 0;
  quotes = 0;
  readonly lists: List[] = [];
  marker: string | null = null;

  private prefix(): string {
    const quotes = '> '.repeat(this.quotes);
    if (this.marker !== null) {
      const marker = this.marker;
      this.marker = null;
      return quotes + '  '.repeat(Math.max(0, this.lists.length - 1)) + marker;
    }
    return quotes + '  '.repeat(this.lists.length);
  }

  private put(text: string): void {
    if (!this.hasText) {
      this.line = this.prefix();
      this.hasText = true;
    } else if (this.space) {
      this.line += ' ';
    }
    this.space = false;
    this.line += text;
    this.written += 1;
  }

  // Text that flows: runs of white space are one space, and none at the start of a line.
  text(text: string): void {
    const parts = text.split(/[ \t\n\r\f]+/);
    parts.forEach((part, index) => {
      if (index > 0 && this.hasText) this.space = true;
      if (part !== '') this.put(part.replace(/\u00a0/g, ' '));
    });
  }

  // Text whose spaces and lines count, as in <pre>.
  preformatted(text: string): void {
    text.split(/\r?\n/).forEach((part, index) => {
      if (index > 0) this.lineBreak();
      if (part !== '') this.put(part.replace(/\u00a0/g, ' '));
    });
  }

  // Something between cells of a table.
  gap(text: string): void {
    if (this.hasText) {
      this.line += text;
      this.space = false;
    }
  }

  // Ends the line if it holds text.
  endLine(): void {
    if (!this.hasText) return;
    this.lines.push(this.line.trimEnd());
    this.line = '';
    this.hasText = false;
    this.space = false;
  }

  // Ends the line, also an empty one, as <br> does.
  lineBreak(): void {
    if (!this.hasText) this.lines.push(('> '.repeat(this.quotes) + '').trimEnd());
    else this.endLine();
    this.written += 1;
  }

  emptyLine(): void {
    this.endLine();
    this.lines.push('> '.repeat(this.quotes).trimEnd());
    this.written += 1;
  }

  rule(): void {
    this.endLine();
    this.put(QUOTE_LINE);
    this.endLine();
  }

  result(): string {
    this.endLine();
    return this.lines
      .join('\n')
      .replace(/\n{4,}/g, '\n\n\n')
      .replace(/^\n+|\n+$/g, '');
  }
}

export function htmlToPlainText(input: string): string {
  const html = input.slice(0, MAX_HTML);
  // Only A to Z change, so positions stay the same as in the original.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const layout = new Layout();
  const blocks: { name: string; written: number }[] = [];
  const links: { target: string | null; text: string }[] = [];
  const cells: number[] = [];
  let pre = 0;
  let index = 0;

  const write = (raw: string) => {
    if (raw === '') return;
    const text = decodeEntities(raw);
    if (pre > 0) layout.preformatted(text);
    else layout.text(text);
    for (const link of links) link.text += text;
  };

  const endLink = () => {
    const link = links.pop();
    const shown = link?.text.replace(/\s+/g, ' ').trim() ?? '';
    if (link?.target && !shown.includes(link.target)) {
      layout.text(shown === '' ? `<${link.target}>` : ` <${link.target}>`);
    }
  };

  const closeBlock = (name: string) => {
    // A block closes all blocks opened inside it that were left open.
    const at = blocks.map((block) => block.name).lastIndexOf(name);
    if (at < 0) return;
    for (const block of blocks.splice(at).reverse()) {
      if (LINES.has(block.name) && block.written === layout.written) layout.emptyLine();
      else layout.endLine();
      if (block.name === 'blockquote') layout.quotes = Math.max(0, layout.quotes - 1);
      if (block.name === 'ul' || block.name === 'ol') layout.lists.pop();
      if (block.name === 'pre') pre = Math.max(0, pre - 1);
      if (block.name === 'tr') cells.pop();
      if (block.name === 'li') layout.marker = null;
    }
  };

  while (index < html.length) {
    const open = html.indexOf('<', index);
    if (open < 0) {
      write(html.slice(index));
      break;
    }
    write(html.slice(index, open));

    if (lower.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      index = end < 0 ? html.length : end + 3;
      continue;
    }
    const tag = /^<(\/?)([a-z][a-z0-9:-]*)/.exec(lower.slice(open, open + 40));
    const next = html[open + 1];
    if (!tag && next !== '!' && next !== '?') {
      // A "<" that starts no tag is part of the text.
      write('<');
      index = open + 1;
      continue;
    }
    const close = tagEnd(html, open + 1);
    if (close < 0) break;
    const whole = html.slice(open, close + 1);
    index = close + 1;
    if (!tag) continue;

    const name = tag[2]!;
    const closing = tag[1] === '/';
    if (!closing && HIDDEN.has(name)) {
      const end = lower.indexOf(`</${name}`, index);
      const after = end < 0 ? -1 : html.indexOf('>', end);
      index = after < 0 ? html.length : after + 1;
      continue;
    }

    if (closing) {
      if (name === 'a') {
        endLink();
      } else if (BLOCKS.has(name)) {
        closeBlock(name);
      }
      continue;
    }

    if (name === 'br') {
      layout.lineBreak();
    } else if (name === 'hr') {
      layout.rule();
    } else if (name === 'a') {
      // Links do not nest: a new one ends the one before.
      endLink();
      links.push({ target: linkTarget(attribute(whole, 'href')), text: '' });
    } else if (name === 'td' || name === 'th') {
      const count = cells[cells.length - 1];
      if (count !== undefined) {
        if (count > 0) layout.gap('\t');
        cells[cells.length - 1] = count + 1;
      }
    } else if (BLOCKS.has(name) && blocks.length >= MAX_DEPTH) {
      layout.endLine();
    } else if (BLOCKS.has(name) && !whole.endsWith('/>')) {
      // A new item ends the one before it in the same list, which may not have been closed.
      const names = blocks.map((block) => block.name);
      const list = Math.max(names.lastIndexOf('ul'), names.lastIndexOf('ol'));
      if (name === 'li' && names.lastIndexOf('li') > list) closeBlock('li');
      layout.endLine();
      blocks.push({ name, written: layout.written });
      if (name === 'blockquote') layout.quotes += 1;
      if (name === 'pre') pre += 1;
      if (name === 'tr') cells.push(0);
      if (name === 'ul' || name === 'ol') layout.lists.push({ ordered: name === 'ol', next: 1 });
      if (name === 'li') {
        const list = layout.lists[layout.lists.length - 1];
        if (list) layout.marker = list.ordered ? `${list.next++}. ` : '- ';
      }
    }
    // Other elements, like <b> or <span>, sit inside the text and leave no trace.
  }
  return layout.result();
}

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Plain text as the paragraphs of the editor: a paragraph for each line, an empty one for an
// empty line. Spaces at the start of a line and several in a row stay, as HTML would drop them.
export function plainTextToHtml(text: string): string {
  if (text === '') return '';
  return text
    .split(/\r?\n/)
    .map((line) => {
      const spaced = escape(line)
        .replace(/^ +/, (spaces) => '&nbsp;'.repeat(spaces.length))
        .replace(/ {2,}/g, (spaces) => ' ' + '&nbsp;'.repeat(spaces.length - 1));
      return `<p>${spaced}</p>`;
    })
    .join('');
}
