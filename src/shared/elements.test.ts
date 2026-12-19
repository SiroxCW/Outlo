import { describe, expect, it } from 'vitest';
import { findElements, withoutElements } from './elements';

const MEGABYTE = 1024 * 1024;

// The time a call takes. A pattern that backtracks needs many seconds for the texts below.
function timed(run: () => unknown): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe('findElements', () => {
  it('finds each element with its attributes and its content', () => {
    const text = '<a><Port kind="x">993</Port> <port>\n143\n</PORT><ports>1</ports></a>';
    expect(findElements(text, 'port').map(({ attrs, body }) => [attrs, body])).toEqual([
      [' kind="x"', '993'],
      ['', '\n143\n'],
    ]);
    const [first] = findElements(text, 'port', 1);
    expect(text.slice(first!.start, first!.end)).toBe('<Port kind="x">993</Port>');
  });

  it('stops at an element that is never closed', () => {
    expect(findElements('<port>1</port><port>2', 'port')).toHaveLength(1);
    expect(findElements('<port>1</port><port', 'port')).toHaveLength(1);
    expect(findElements('no markup at all', 'port')).toEqual([]);
  });

  it.each([
    ['opening tags that never end', '<head '],
    ['opening tags that are never closed', '<head>'],
    ['closing tags only', '</head>'],
  ])('reads a megabyte of %s in one pass', (_name, piece) => {
    const text = piece.repeat(Math.floor(MEGABYTE / piece.length));
    expect(timed(() => findElements(text, 'head'))).toBeLessThan(1000);
  });
});

describe('withoutElements', () => {
  it('cuts the elements out and keeps the rest', () => {
    const svg = '<svg><script>alert(1)</script><path d="M0"/><SCRIPT src="x"></SCRIPT></svg>';
    expect(withoutElements(svg, 'script')).toBe('<svg><path d="M0"/></svg>');
    expect(withoutElements('<svg/>', 'script')).toBe('<svg/>');
  });

  it('reads a megabyte of opening tags in one pass', () => {
    const text = '<script '.repeat(MEGABYTE / 8);
    expect(timed(() => withoutElements(text, 'script'))).toBeLessThan(1000);
  });
});
