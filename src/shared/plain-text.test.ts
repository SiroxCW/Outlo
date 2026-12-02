import { describe, expect, it } from 'vitest';
import { htmlToPlainText, plainTextToHtml, QUOTE_LINE } from './plain-text';

const plain = htmlToPlainText;

describe('HTML as plain text', () => {
  it('puts each paragraph on a line and keeps empty paragraphs as empty lines', () => {
    expect(plain('<p>Hello Anna,</p><p></p><p>see you <b>on</b> Friday.</p>')).toBe(
      'Hello Anna,\n\nsee you on Friday.',
    );
    // As Outlook writes them, and as this app sends what the editor wrote.
    expect(
      plain('<p class="MsoNormal">One<o:p></o:p></p><p class="MsoNormal">&nbsp;</p><p>Two</p>'),
    ).toBe('One\n\nTwo');
    expect(plain('<p style="margin: 0">One</p><p style="margin: 0"><br></p><p>Two</p>')).toBe(
      'One\n\nTwo',
    );
    expect(plain('<div>a</div><div><div>b</div></div>')).toBe('a\nb');
  });

  it('flows text as a browser does, but keeps the lines of preformatted text', () => {
    expect(plain('<p>  Many\n   spaces   and\tbreaks </p>')).toBe('Many spaces and breaks');
    expect(plain('one<br>two<br><br>three')).toBe('one\ntwo\n\nthree');
    expect(plain('<p>Line<br></p><p>Next</p>')).toBe('Line\nNext');
    expect(plain('<pre>  a  b\n\n  c</pre>')).toBe('  a  b\n\n  c');
    expect(plain('a&nbsp;&nbsp;b')).toBe('a  b');
    expect(plain('<p>no<span>space</span> <i>inside</i></p>')).toBe('nospace inside');
  });

  it('writes signs and letters, also from numbers and the old Windows signs', () => {
    expect(
      plain('Q&amp;A &lt;3 &quot;yes&quot; &euro;5 &hellip; &auml;&Ouml;&ccedil;&eacute;&szlig;'),
    ).toBe('Q&A <3 "yes" \u20ac5 \u2026 \u00e4\u00d6\u00e7\u00e9\u00df');
    expect(plain('&#8364; &#x1F600; &#150; &#0; &unknown; & alone')).toBe(
      '\u20ac \u{1f600} \u2013 \ufffd &unknown; & alone',
    );
    expect(plain('a < b and c <3')).toBe('a < b and c <3');
  });

  it('leaves out what a reader never sees', () => {
    expect(
      plain(
        '<html><head><title>T</title><style>p{color:red}</style></head><body><!-- note --><script>x()</script><p>Shown</p></body></html>',
      ),
    ).toBe('Shown');
    expect(plain('<p>Logo <img src="cid:logo" alt="Logo"> here</p>')).toBe('Logo here');
  });

  it('marks list items, also numbered and nested ones', () => {
    expect(
      plain('<ul><li>Milk</li><li>Bread<ul><li>white</li><li>dark</li></ul></li><li>Tea</li></ul>'),
    ).toBe('- Milk\n- Bread\n  - white\n  - dark\n- Tea');
    expect(plain('<p>Steps:</p><ol><li><p>First</p></li><li>Second</li></ol><p>Done</p>')).toBe(
      'Steps:\n1. First\n2. Second\nDone',
    );
    // Items left open, and an empty one.
    expect(plain('<ul><li>a<li><li>c</ul>after')).toBe('- a\n- c\nafter');
  });

  it('shows where a link goes when its text does not', () => {
    expect(plain('See <a href="https://example.com/plan">the plan</a>.')).toBe(
      'See the plan <https://example.com/plan>.',
    );
    expect(plain('<a href="https://example.com">https://example.com</a>')).toBe(
      'https://example.com',
    );
    expect(plain('<a href="mailto:anna@x.example?subject=Hi">Anna</a>')).toBe(
      'Anna <anna@x.example>',
    );
    expect(plain('<a href="mailto:anna@x.example">anna@x.example</a>')).toBe('anna@x.example');
    expect(plain('<a href="https://x.example/?a=1&amp;b=2"><img src="b.png"></a>')).toBe(
      '<https://x.example/?a=1&b=2>',
    );
    // Addresses a reader cannot use are not shown.
    expect(plain('<a href="javascript:alert(1)">Click</a> <a href="#top">Top</a>')).toBe(
      'Click Top',
    );
  });

  it('quotes blockquotes and separates the cells of a table', () => {
    expect(
      plain(
        '<p>Anna wrote:</p><blockquote><p>Hi</p><p></p><blockquote>Old</blockquote></blockquote><p>Yes</p>',
      ),
    ).toBe('Anna wrote:\n> Hi\n>\n> > Old\nYes');
    expect(
      plain(
        '<table><tr><td>Name</td><td>Size</td></tr><tr><td>a.pdf</td><td>9 KB</td></tr></table>',
      ),
    ).toBe('Name\tSize\na.pdf\t9 KB');
  });

  it('turns the quote of an answer into the plain text Outlook writes', () => {
    const quote =
      '<hr style="display:inline-block;width:98%" tabindex="-1"><div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" style="font-size:11pt"><b>From:</b> Anna &lt;anna@x.example&gt;<br><b>Sent:</b> Friday<br><b>To:</b> Me<br><b>Subject:</b> Plans</font><div>&nbsp;</div></div><div><p>See you</p></div>';
    expect(plain(quote)).toBe(
      `${QUOTE_LINE}\nFrom: Anna <anna@x.example>\nSent: Friday\nTo: Me\nSubject: Plans\n\nSee you`,
    );
  });

  it('keeps at most two empty lines in a row and none at the ends', () => {
    expect(plain('<p></p><p>a</p><p></p><p></p><p></p><p></p><p>b</p><p></p>')).toBe('a\n\n\nb');
  });

  it('copes with broken HTML', () => {
    expect(plain('<p>open <b>bold')).toBe('open bold');
    expect(plain('</div></li></blockquote>text</p>')).toBe('text');
    expect(plain('<p title="a > b">x</p><')).toBe('x\n<');
    expect(plain("<a href='https://x.example/?q=>'>Go</a> on")).toBe(
      'Go <https://x.example/?q=>> on',
    );
    // A quote that never closes.
    expect(plain('<p title="open>text</p> and <b>more</b>')).toBe('text\nand more');
    expect(plain('<div <p>')).toBe('');
  });
});

describe('HTML made to be slow', () => {
  it.each([
    ['nested lists', '<ul><li>'.repeat(200_000)],
    ['nested quotes', '<blockquote>'.repeat(200_000) + '</blockquote>'.repeat(200_000)],
    ['quotes that never close', '<a title="'.repeat(200_000)],
    ['links that never close', '<a href="https://x.example">a'.repeat(100_000)],
  ])('takes little time with %s', (_name, html) => {
    const started = performance.now();
    htmlToPlainText(html);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('plain text as paragraphs of the editor', () => {
  it('makes a paragraph of each line, safely', () => {
    expect(plainTextToHtml('Hi <Anna> & co\n\nBye')).toBe(
      '<p>Hi &lt;Anna&gt; &amp; co</p><p></p><p>Bye</p>',
    );
    expect(plainTextToHtml('')).toBe('');
    expect(plainTextToHtml('  a  b')).toBe('<p>&nbsp;&nbsp;a &nbsp;b</p>');
  });

  it('comes back as the same text', () => {
    const text = 'Line one\n\n  indented <b>not bold</b>\n\n\nend  with   gaps';
    expect(plain(plainTextToHtml(text))).toBe(text);
  });
});
