import { describe, expect, it } from 'vitest';
import { endsAddress, isValidAddress, parseAddresses, takesSuggestion } from './addresses';
import { createDateGroups } from './dateGroups';
import {
  conversationTopic,
  formatAddress,
  formatRecipient,
  formatAddresses,
  formatListTime,
  formatSize,
} from './format';
import { createListLayout, expandRow, type ListGroup } from './listLayout';
import { fitRecipients, type RecipientMetrics } from './recipientFit';
import { DEFAULT_SORT, formatSort, groupLabel, parseSort, sortBy } from './sorting';

const at = (year: number, month: number, day: number, hour = 0) =>
  new Date(year, month - 1, day, hour).getTime();

describe('createDateGroups', () => {
  // Friday, 27 November 2026.
  const groups = createDateGroups(new Date(2026, 10, 27, 15, 30));
  const keys = groups.map((group) => group.key);

  it('starts with today and yesterday, then the earlier days of the week', () => {
    expect(keys.slice(0, 7)).toEqual([
      'today',
      'yesterday',
      'day-3',
      'day-2',
      'day-1',
      'day-0',
      'lastWeek',
    ]);
    expect(groups[0]!.start).toBe(at(2026, 11, 27));
    expect(groups[2]!.label).toEqual({ text: 'Wednesday' });
    expect(groups[5]!.start).toBe(at(2026, 11, 22));
  });

  it('continues with the weeks before and ends with older', () => {
    expect(keys.slice(6)).toEqual([
      'lastWeek',
      'twoWeeksAgo',
      'threeWeeksAgo',
      'lastMonth',
      'older',
    ]);
    expect(groups.find((group) => group.key === 'lastWeek')!.start).toBe(at(2026, 11, 15));
    expect(groups.at(-1)!.start).toBe(0);
  });

  it('never lets a group start later than the one before', () => {
    for (let day = 1; day <= 60; day++) {
      const starts = createDateGroups(new Date(2026, 0, day, 12)).map((group) => group.start);
      expect(starts).toEqual([...starts].sort((a, b) => b - a));
      expect(new Set(starts).size).toBe(starts.length);
    }
  });

  it('has no weekday groups on a Sunday and Monday', () => {
    const sunday = createDateGroups(new Date(2026, 10, 22, 9)).map((group) => group.key);
    expect(sunday.slice(0, 3)).toEqual(['today', 'yesterday', 'lastWeek']);
    const monday = createDateGroups(new Date(2026, 10, 23, 9)).map((group) => group.key);
    expect(monday.slice(0, 3)).toEqual(['today', 'yesterday', 'lastWeek']);
  });

  it('adds "earlier this month" late in a month', () => {
    const late = createDateGroups(new Date(2026, 10, 30, 9)).map((group) => group.key);
    expect(late).toContain('earlierThisMonth');
  });
});

describe('createListLayout', () => {
  const groups: ListGroup[] = [
    { key: 'a', label: 'A', count: 2, offset: 0 },
    { key: 'empty', label: 'Empty', count: 0, offset: 2 },
    { key: 'b', label: 'B', count: 3, offset: 2 },
  ];

  it('puts a header before the messages of every group that has some', () => {
    const layout = createListLayout(groups, new Set());
    expect(layout.rowCount).toBe(7);
    const rows = Array.from({ length: 7 }, (_, index) => layout.rowAt(index));
    expect(rows.map((row) => (row.kind === 'header' ? row.group.key : row.offset))).toEqual([
      'a',
      0,
      1,
      'b',
      2,
      3,
      4,
    ]);
  });

  it('hides the messages of a collapsed group but keeps its header', () => {
    const layout = createListLayout(groups, new Set(['a']));
    expect(layout.rowCount).toBe(5);
    expect(layout.rowAt(0)).toMatchObject({ kind: 'header' });
    expect(layout.rowAt(1)).toMatchObject({ kind: 'header', group: { key: 'b' } });
    expect(layout.rowAt(2)).toMatchObject({ kind: 'message', offset: 2 });
  });

  it('finds the row of a message', () => {
    const layout = createListLayout(groups, new Set());
    expect(layout.rowOfOffset(0)).toBe(1);
    expect(layout.rowOfOffset(4)).toBe(6);
    expect(layout.rowOfOffset(5)).toBeNull();
    expect(createListLayout(groups, new Set(['b'])).rowOfOffset(3)).toBeNull();
  });

  it('puts the messages of an open conversation below its row', () => {
    const layout = expandRow(createListLayout(groups, new Set()), 2, 2);
    expect(layout.rowCount).toBe(9);
    const rows = Array.from({ length: 9 }, (_, index) => layout.rowAt(index));
    expect(
      rows.map((row) =>
        row.kind === 'header' ? row.group.key : row.kind === 'child' ? `c${row.index}` : row.offset,
      ),
    ).toEqual(['a', 0, 1, 'b', 2, 'c0', 'c1', 3, 4]);
    expect(rows[5]).toMatchObject({ kind: 'child', offset: 2, group: { key: 'b' } });
    expect(layout.rowOfOffset(1)).toBe(2);
    expect(layout.rowOfOffset(2)).toBe(4);
    expect(layout.rowOfOffset(3)).toBe(7);
  });

  it('leaves the list as it is when the open conversation is not shown', () => {
    const plain = createListLayout(groups, new Set(['b']));
    expect(expandRow(plain, 3, 4)).toBe(plain);
    expect(expandRow(plain, 0, 0)).toBe(plain);
  });

  it('handles a very long list without building it', () => {
    const big = createListLayout(
      [{ key: 'x', label: 'X', count: 5_000_000, offset: 0 }],
      new Set(),
    );
    expect(big.rowCount).toBe(5_000_001);
    expect(big.rowAt(4_999_999)).toMatchObject({ kind: 'message', offset: 4_999_998 });
  });

  it('is empty without messages', () => {
    expect(createListLayout([], new Set()).rowCount).toBe(0);
  });
});

describe('formatListTime', () => {
  const now = new Date(2026, 10, 27, 15, 30);

  it('shows the time for today', () => {
    expect(formatListTime(at(2026, 11, 27, 9), now)).toMatch(/^9:00\sAM$/);
  });

  it('shows weekday and date for the last days', () => {
    expect(formatListTime(at(2026, 11, 25, 9), now)).toBe('Wed 11/25');
  });

  it('shows the full date for older messages', () => {
    expect(formatListTime(at(2026, 10, 2, 9), now)).toBe('10/2/2026');
  });
});

describe('formatSize', () => {
  it('uses the fitting unit', () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(20_480)).toBe('20 KB');
    expect(formatSize(3_145_728)).toBe('3.0 MB');
  });
});

describe('formatRecipient', () => {
  it('always shows the address a mail goes to, next to the name', () => {
    expect(formatRecipient({ name: 'Anna Berg', address: 'anna@bluepeak.example' })).toBe(
      'Anna Berg <anna@bluepeak.example>',
    );
    // A name that reads like another address does not hide the real one.
    expect(
      formatRecipient({ name: 'support@bank.example', address: 'attacker@evil.example' }),
    ).toBe('support@bank.example <attacker@evil.example>');
  });

  it('shows the address once when there is no name, or the name is the address', () => {
    expect(formatRecipient({ name: '', address: 'anna@bluepeak.example' })).toBe(
      'anna@bluepeak.example',
    );
    expect(
      formatRecipient({ name: ' Anna@Bluepeak.example ', address: 'anna@bluepeak.example' }),
    ).toBe('anna@bluepeak.example');
    // What the user typed that is no address yet.
    expect(formatRecipient({ name: '', address: 'anna' })).toBe('anna');
    expect(formatRecipient({ name: 'Anna', address: '' })).toBe('Anna');
  });
});

describe('formatAddress and formatAddresses', () => {
  const own = new Set(['alex@mailbox.example', 'alex@work.example']);

  it('shows only the name outside all inboxes mode', () => {
    expect(
      formatAddresses([
        { name: 'Alex Morgan', address: 'alex@mailbox.example' },
        { name: '', address: 'anna@bluepeak.example' },
      ]),
    ).toBe('Alex Morgan; anna@bluepeak.example');
  });

  it('adds the email next to own names without duplicating missing or identical names', () => {
    expect(
      formatAddresses(
        [
          { name: 'Anna Berg', address: 'anna@bluepeak.example' },
          { name: 'Alex Morgan', address: 'ALEX@Work.Example' },
          { name: '', address: 'alex@mailbox.example' },
          { name: 'alex@mailbox.example', address: 'alex@mailbox.example' },
        ],
        own,
      ),
    ).toBe(
      'Anna Berg; Alex Morgan (ALEX@Work.Example); alex@mailbox.example; alex@mailbox.example',
    );
    expect(formatAddress({ name: 'Alex Morgan', address: '' }, own)).toBe('Alex Morgan');
  });
});

describe('sorting', () => {
  it('stores a sort as text and reads it back', () => {
    const sort = { field: 'subject', descending: false } as const;
    expect(parseSort(formatSort(sort))).toEqual(sort);
    expect(parseSort(formatSort(DEFAULT_SORT))).toEqual(DEFAULT_SORT);
  });

  it('falls back to newest first for anything it does not know', () => {
    for (const value of ['', 'size:desc', 'date', 'date:up', 'from:asc:extra']) {
      expect(parseSort(value)).toEqual(DEFAULT_SORT);
    }
  });

  it('starts names at A and the rest with the most important on top', () => {
    expect(sortBy('from')).toEqual({ field: 'from', descending: false });
    expect(sortBy('subject').descending).toBe(false);
    expect(sortBy('date').descending).toBe(true);
    expect(sortBy('importance').descending).toBe(true);
    expect(sortBy('flag').descending).toBe(true);
  });

  it('names the groups, also the empty ones', () => {
    expect(groupLabel('from', 'Anna Berg')).toBe('Anna Berg');
    expect(groupLabel('from', '')).toBe('(No sender)');
    expect(groupLabel('subject', '  ')).toBe('(No subject)');
    expect(groupLabel('importance', 'high')).toBe('High importance');
    expect(groupLabel('flag', 'unflagged')).toBe('Not flagged');
  });
});

describe('conversationTopic', () => {
  it('takes away the prefixes of answers and forwards, also several and in other languages', () => {
    expect(conversationTopic('RE: Budget')).toBe('Budget');
    expect(conversationTopic('Re: FW: re[2]: Budget')).toBe('Budget');
    expect(conversationTopic('AW: WG: Angebot')).toBe('Angebot');
    expect(conversationTopic('  Fwd:Plans ')).toBe('Plans');
  });

  it('leaves words alone that only start like a prefix', () => {
    expect(conversationTopic('Review: the plan')).toBe('Review: the plan');
    expect(conversationTopic('Reminder')).toBe('Reminder');
    expect(conversationTopic('')).toBe('');
  });
});

describe('addresses as typed', () => {
  it('reads names, angle brackets and lists', () => {
    expect(
      parseAddresses(' anna@x.example; "Berg, Ben" <ben@x.example>,\nCara <cara@x.example>;'),
    ).toEqual([
      { name: '', address: 'anna@x.example' },
      { name: 'Berg, Ben', address: 'ben@x.example' },
      { name: 'Cara', address: 'cara@x.example' },
    ]);
    expect(endsAddress('"Berg')).toBe(false);
    expect(endsAddress('"Berg, Ben" <ben@x.example>')).toBe(true);
  });

  it('tells addresses from other text', () => {
    expect(isValidAddress('anna@x.example')).toBe(true);
    expect(isValidAddress('anna@localhost')).toBe(false);
    expect(isValidAddress('Anna Berg')).toBe(false);
    expect(isValidAddress('a b@x.example')).toBe(false);
  });

  it('takes a suggestion for a name or the start of its address, but keeps a new address', () => {
    const mira = { name: 'Mira Novak', address: 'mira.novak@larchmont.example' };
    expect(takesSuggestion('mir', mira)).toBe(true);
    expect(takesSuggestion('Mira N', mira)).toBe(true);
    expect(takesSuggestion('mira.novak@larchmont.ex', mira)).toBe(true);
    expect(takesSuggestion(' Mira.Novak@Larchmont.example ', mira)).toBe(true);
    expect(takesSuggestion('mira@novak.example', mira)).toBe(false);
    expect(takesSuggestion('novak@larchmont.example', mira)).toBe(false);
  });
});

describe('fitRecipients', () => {
  const metrics = (
    widths: number[],
    toggle: (hidden: number) => number = (hidden) => (hidden === 1 ? 56 : 64),
    totalCount = widths.length,
  ): RecipientMetrics => ({
    totalCount,
    cumulativeWidths: widths,
    toggleWidth: toggle,
    gap: 6,
  });

  it('shows every recipient without overflowing when the list is empty, unmeasured or fits', () => {
    expect(fitRecipients(300, metrics([]))).toEqual({ visibleCount: 0, overflowing: false });
    expect(fitRecipients(0, metrics([100, 200]))).toEqual({ visibleCount: 2, overflowing: false });
    expect(fitRecipients(Number.NaN, metrics([100, 200]))).toEqual({
      visibleCount: 2,
      overflowing: false,
    });
    expect(fitRecipients(200, metrics([100, 200]))).toEqual({
      visibleCount: 2,
      overflowing: false,
    });
    expect(fitRecipients(200, metrics([100, 200.4]))).toEqual({
      visibleCount: 2,
      overflowing: false,
    });
  });

  it('marks a single overflowing recipient so it can be expanded', () => {
    expect(fitRecipients(150, metrics([240]))).toEqual({ visibleCount: 1, overflowing: true });
    expect(fitRecipients(240, metrics([240]))).toEqual({ visibleCount: 1, overflowing: false });
  });

  it('keeps as many complete recipients as fit alongside the hidden-count toggle', () => {
    // 5 recipients ending at 80, 160, 240, 320, 400. With gap 6 and toggle 64, 2 fit in 230.
    const five = metrics([80, 160, 240, 320, 400]);
    expect(fitRecipients(230, five)).toEqual({ visibleCount: 2, overflowing: true });
    expect(fitRecipients(229, five)).toEqual({ visibleCount: 1, overflowing: true });
    // Narrower toggle for "+1 other" (56px) lets 4 recipients fit in 382 (320 + 6 + 56).
    expect(fitRecipients(382, five)).toEqual({ visibleCount: 4, overflowing: true });
    expect(fitRecipients(400, five)).toEqual({ visibleCount: 5, overflowing: false });
  });

  it('keeps the first recipient visible (to truncate) when even it does not fit with the toggle', () => {
    expect(fitRecipients(120, metrics([180, 280, 380]))).toEqual({
      visibleCount: 1,
      overflowing: true,
    });
  });

  it('accounts for wider toggles when hiding ten or more recipients', () => {
    const twelve = metrics(
      Array.from({ length: 12 }, (_, index) => (index + 1) * 50),
      (hidden) => (hidden >= 10 ? 72 : hidden === 1 ? 56 : 64),
    );
    // 2 visible (100px) + 6 + 72 (+10 others) = 178: fits in 178, not in 177.
    expect(fitRecipients(178, twelve)).toEqual({ visibleCount: 2, overflowing: true });
    expect(fitRecipients(177, twelve)).toEqual({ visibleCount: 1, overflowing: true });
  });

  it('treats a partial measurement prefix as overflowing and uses totalCount for hidden count', () => {
    const huge = metrics([80, 160, 240], (hidden) => (hidden >= 1000 ? 88 : 64), 5000);
    // Even if all 3 measured items fit in 400px, 4997 unmeasured items remain hidden.
    expect(fitRecipients(400, huge)).toEqual({ visibleCount: 3, overflowing: true });
    // 2 visible (160) + 6 + 88 (+4998 others) = 254 fits in 260, 3 visible (240 + 6 + 88 = 334) does not.
    expect(fitRecipients(260, huge)).toEqual({ visibleCount: 2, overflowing: true });
  });
});
