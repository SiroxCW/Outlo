import { describe, expect, it } from 'vitest';
import { MAX_NOTICE_BODY, MAX_NOTICE_TITLE } from '@shared/api';
import { bannersOff, escapeMarkup, isInhibited, MAX_NOTICES, readNotices } from './notices';

describe('notices', () => {
  it('takes notices that make sense, with what they open, and cuts long text', () => {
    const long = 'x'.repeat(5000);
    expect(
      readNotices([
        { title: 'Ada', body: 'Hello', target: { messageId: 7 } },
        { title: long, body: long, target: { accountId: 2 } },
      ]),
    ).toEqual([
      { title: 'Ada', body: 'Hello', target: { messageId: 7 } },
      {
        title: 'x'.repeat(MAX_NOTICE_TITLE),
        body: 'x'.repeat(MAX_NOTICE_BODY),
        target: { accountId: 2 },
      },
    ]);
  });

  it('leaves out what does not make sense, and stops at the most one request may show', () => {
    const fine = { title: 'A', body: 'B', target: { messageId: 1 } };
    expect(readNotices('nothing')).toEqual([]);
    const wrong = [
      null,
      'text',
      { ...fine, title: 5 },
      { ...fine, body: null },
      { ...fine, target: undefined },
      { ...fine, target: { messageId: 0 } },
      { ...fine, target: { messageId: -3 } },
      { ...fine, target: { messageId: 1.5 } },
      { ...fine, target: { accountId: '2' } },
      { ...fine, target: { url: 'https://example.com' } },
    ];
    for (const entry of wrong) expect(readNotices([entry]), JSON.stringify(entry)).toEqual([]);
    expect(readNotices([...wrong, fine])).toEqual([]);
    expect(readNotices([fine, ...wrong])).toEqual([fine]);
    expect(readNotices(Array.from({ length: 20 }, () => fine))).toHaveLength(MAX_NOTICES);
  });

  it('keeps signs that desktops would read as markup as text', () => {
    expect(escapeMarkup('Q&A <b>today</b> & more')).toBe(
      'Q&amp;A &lt;b&gt;today&lt;/b&gt; &amp; more',
    );
  });

  it('reads the answers of the desktop about do not disturb', () => {
    expect(isInhibited('(<true>,)\n')).toBe(true);
    expect(isInhibited('(<false>,)\n')).toBe(false);
    expect(bannersOff('false\n')).toBe(true);
    expect(bannersOff('true\n')).toBe(false);
  });
});
