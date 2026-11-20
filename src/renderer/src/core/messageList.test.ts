// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PAGE_SIZE, type ListEntry } from '@shared/api';
import { MessageListSource } from './messageList';

const TOTAL = 1234;
// The list of the fake core: message ID 1000 + offset, until a change moves them by one.
let shift = 0;
const entry = (offset: number) => ({ id: 1000 + offset + shift }) as ListEntry;

const request = vi.fn(async (name: string, params: Record<string, unknown>) => {
  if (name === 'messages.countByTime') return [TOTAL];
  if (name !== 'messages.list') throw new Error(name);
  const offset = params.offset as number;
  const limit = Math.min(params.limit as number, TOTAL - offset);
  return {
    total: TOTAL,
    offset,
    messages: Array.from({ length: limit }, (_, i) => entry(offset + i)),
  };
});

function source() {
  window.outlo = { request } as unknown as typeof window.outlo;
  return new MessageListSource({ folderId: 7 }, 'all', {
    show: 'all',
    sort: { field: 'date', descending: true },
    conversations: false,
  });
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const lists = () => request.mock.calls.filter(([name]) => name === 'messages.list');

afterEach(() => {
  request.mockClear();
  shift = 0;
});

describe('the rows of a list', () => {
  it('finds loaded rows by ID without fetching, also after their page was replaced', async () => {
    const list = source();
    expect(list.peek(1000)).toBeUndefined();
    list.get(0);
    list.get(150);
    await settled();
    expect(list.peek(1000)).toEqual({ entry: entry(0), offset: 0 });
    expect(list.peek(1150)).toEqual({ entry: entry(150), offset: 150 });
    expect(list.peek(1250)).toBeUndefined();
    const before = lists().length;
    list.peek(1999);
    expect(lists()).toHaveLength(before);

    // New mail moves every row by one. The page loaded again tells where they are now.
    shift = 1;
    list.refresh();
    await settled();
    list.get(0);
    await settled();
    expect(list.peek(1001)).toEqual({ entry: entry(0), offset: 0 });
    expect(list.peek(1000)).toBeUndefined();
    // The second page is not loaded again yet, so its rows stay where they were seen. A row on
    // both pages is where the page loaded last has it.
    expect(list.peek(1150)?.offset).toBe(150);
    expect(list.peek(1100)?.offset).toBe(99);
  });

  it('fetches a range in parts of the largest page, both ends included', async () => {
    const list = source();
    await settled();
    request.mockClear();
    const rows = await list.rows(10, 10 + MAX_PAGE_SIZE + 5);
    expect(rows.map((row) => row.id)).toEqual(
      Array.from({ length: MAX_PAGE_SIZE + 6 }, (_, i) => 1010 + i),
    );
    expect(lists().map(([, params]) => [params.offset, params.limit])).toEqual([
      [10, MAX_PAGE_SIZE],
      [10 + MAX_PAGE_SIZE, 6],
    ]);
    expect(lists()[0]![1]).toMatchObject({ folderId: 7, filter: 'all', conversations: false });
    expect(await list.rows(5, 5)).toEqual([entry(5)]);
    // The pages on screen stay as they are.
    expect(list.peek(1010)).toBeUndefined();
  });
});
