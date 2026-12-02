import { describe, expect, it } from 'vitest';
import { QUOTE_LINE } from '@shared/plain-text';
import {
  buildQuote,
  convertDraft,
  draftBody,
  draftHtml,
  draftPreview,
  responseRecipients,
  responseSubject,
  splitDraftBody,
  type QuotedMessage,
} from './compose';

const me = 'alex@mailbox.example';
const anna = { name: 'Anna Berg', address: 'anna@bluepeak.example' };
const ben = { name: '', address: 'ben@bluepeak.example' };
const source: QuotedMessage = {
  subject: 'Plans',
  from: anna,
  to: [{ name: 'Alex', address: 'Alex@Mailbox.example' }, ben],
  cc: [anna],
  receivedAt: Date.UTC(2026, 10, 27, 9, 30),
};

describe('answers', () => {
  it('adds RE: or FW: once', () => {
    expect(responseSubject('reply', 'Plans')).toBe('RE: Plans');
    expect(responseSubject('replyAll', 'Re: Plans')).toBe('Re: Plans');
    expect(responseSubject('forward', 'RE: Plans')).toBe('FW: RE: Plans');
    expect(responseSubject('forward', 'Fwd: Plans')).toBe('Fwd: Plans');
  });

  it('replies to the sender, and to all but the user once each', () => {
    expect(responseRecipients('reply', source, me)).toEqual({ to: [anna], cc: [] });
    expect(responseRecipients('replyAll', source, me)).toEqual({ to: [anna, ben], cc: [] });
    expect(responseRecipients('forward', source, me)).toEqual({ to: [], cc: [] });
  });

  it('answers the own message to the people it went to', () => {
    const own = { ...source, from: { name: 'Alex', address: me }, cc: [] };
    expect(responseRecipients('reply', own, me).to).toEqual(own.to);
    expect(responseRecipients('replyAll', own, me).to).toEqual([ben]);
    const toSelf = { ...own, to: [{ name: 'Alex', address: me }] };
    expect(responseRecipients('replyAll', toSelf, me).to).toEqual([own.from]);
  });
});

describe('quotes', () => {
  it('writes who wrote to whom, made safe, above the message', () => {
    const quote = buildQuote(
      { ...source, subject: '<b>Plans</b>' },
      { contentType: 'text', content: 'Line one\nLine <two>' },
      '',
    );
    expect(quote).toContain('<b>From:</b> Anna Berg &lt;anna@bluepeak.example&gt;<br>');
    expect(quote).toContain(
      '<b>To:</b> Alex &lt;Alex@Mailbox.example&gt;; ben@bluepeak.example<br>',
    );
    expect(quote).toContain('<b>Cc:</b> Anna Berg');
    expect(quote).toMatch(/<b>Sent:<\/b> \w+day, November 27, 2026 \d+:30 [AP]M/);
    expect(quote).toContain('<b>Subject:</b> &lt;b&gt;Plans&lt;/b&gt;');
    expect(quote).toContain('<div>Line one<br>Line &lt;two&gt;</div>');
    // Nothing that would make the app show it as mail with colours of its own.
    expect(quote).not.toMatch(/color|bgcolor|background|<style/i);
  });

  it('keeps the body of an HTML mail with its styles, and falls back to the preview', () => {
    const html =
      '<html><head><title>x</title><style>p{}</style></head><body dir="ltr"><p>Hi</p></body></html>';
    expect(buildQuote(source, { contentType: 'html', content: html }, '')).toContain(
      '<div><style>p{}</style><p>Hi</p></div>',
    );
    expect(buildQuote(source, null, 'The start & more')).toContain(
      '<div>The start &amp; more</div>',
    );
  });
});

describe('the body for the provider', () => {
  it('keeps empty lines and gives paragraphs no spacing', () => {
    const html = draftHtml('<p>Hi</p><p></p><p>Bye</p>', '');
    expect(html).toContain(
      '<p style="margin: 0">Hi</p><p style="margin: 0"><br></p><p style="margin: 0">Bye</p>',
    );
    expect(html).toMatch(/^<html><head><meta [^>]*charset=utf-8"><\/head><body>/);
    expect(draftHtml('<p>Hi</p>', '<div>quote</div>')).toContain('</div><br><div>quote</div>');
  });

  it('previews the text with its signs', () => {
    expect(draftPreview('<p>Tom &amp; Jerry &lt;3</p><p>Next</p>', '')).toBe('Tom & Jerry <3 Next');
    expect(draftPreview('', '<div>Quoted</div>')).toBe('Quoted');
  });
});

describe('drafts in plain text', () => {
  it('go as Outlook writes plain text: the text, an empty line and the quote', () => {
    expect(draftBody('Hi', 'Quote', true)).toEqual({ contentType: 'text', content: 'Hi\n\nQuote' });
    expect(draftBody('Hi', '', true)).toEqual({ contentType: 'text', content: 'Hi' });
    expect(draftBody('<p>Hi</p>', '', false).contentType).toBe('html');
    expect(draftPreview('Tom &amp; <b>Jerry</b>\n\nnext', 'Quote', true)).toBe(
      'Tom &amp; <b>Jerry</b> next Quote',
    );
  });

  it('take the quote of an answer along when they change format, and find it again', () => {
    const quote = buildQuote(source, { contentType: 'html', content: '<p>Earlier</p>' }, '');
    const plain = convertDraft('<p><b>Hi</b></p>', quote, true);
    expect(plain.text).toBe('Hi');
    expect(plain.quote.startsWith(`${QUOTE_LINE}\nFrom: Anna Berg <anna@bluepeak.example>\n`)).toBe(
      true,
    );
    expect(plain.quote.endsWith('Subject: Plans\n\nEarlier')).toBe(true);
    expect(splitDraftBody(draftBody(plain.text, plain.quote, true))).toEqual({
      ...plain,
      plainText: true,
    });

    const html = convertDraft(plain.text, plain.quote, false);
    expect(html.text).toBe('<p>Hi</p>');
    expect(splitDraftBody(draftBody(html.text, html.quote, false)).quote).toBe(html.quote);
    expect(convertDraft('Hi', '', false)).toEqual({ text: '<p>Hi</p>', quote: '' });
  });
});

describe('drafts written elsewhere', () => {
  const quote = buildQuote(source, { contentType: 'html', content: '<p>Earlier</p>' }, '');

  it('takes apart what this app saved, and the quote stays the same with each save', () => {
    const split = splitDraftBody({
      contentType: 'html',
      content: draftHtml('<p>Hi</p><p></p>', quote),
    });
    expect(split).toEqual({
      text:
        '<div style="font-family: Aptos, Calibri, Helvetica, sans-serif; font-size: 12pt;">' +
        '<p style="margin: 0">Hi</p><p style="margin: 0"><br></p></div>',
      quote,
      plainText: false,
    });
    // The editor makes paragraphs of the text before it is saved again.
    const again = draftHtml('<p>Hi</p><p></p>', split.quote);
    expect(splitDraftBody({ contentType: 'html', content: again }).quote).toBe(quote);
  });

  it('finds the quote of Outlook on the web, with the styles its classes need', () => {
    const body =
      '<html><head><style>.x { color: red }</style></head><body>' +
      '<div class="elementToProof">See below</div><div id="appendonsend"></div>' +
      '<hr style="display:inline-block;width:98%" tabindex="-1">' +
      '<div id="divRplyFwdMsg" dir="ltr"><b>From:</b> Anna</div><div class="x">Earlier</div>' +
      '</body></html>';
    expect(splitDraftBody({ contentType: 'html', content: body })).toEqual({
      text: '<div class="elementToProof">See below</div>',
      quote:
        '<style>.x { color: red }</style><div id="appendonsend"></div>' +
        '<hr style="display:inline-block;width:98%" tabindex="-1">' +
        '<div id="divRplyFwdMsg" dir="ltr"><b>From:</b> Anna</div><div class="x">Earlier</div>',
      plainText: false,
    });
    const mobile = '<div>Ok</div><div id="mail-editor-reference-message-container">Old</div>';
    expect(splitDraftBody({ contentType: 'html', content: mobile })).toEqual({
      text: '<div>Ok</div>',
      quote: '<div id="mail-editor-reference-message-container">Old</div>',
      plainText: false,
    });
  });

  it('keeps a draft without a quote whole', () => {
    expect(
      splitDraftBody({ contentType: 'html', content: '<body><p>Just this</p></body>' }),
    ).toEqual({
      text: '<p>Just this</p>',
      quote: '',
      plainText: false,
    });
  });

  it('keeps plain text plain, with the quote from the line of underscores', () => {
    const content =
      'Hi <you>\r\n\r\nBye\r\n\r\n________________________________\r\nFrom: Anna\r\nEarlier';
    expect(splitDraftBody({ contentType: 'text', content })).toEqual({
      text: 'Hi <you>\n\nBye',
      quote: '________________________________\nFrom: Anna\nEarlier',
      plainText: true,
    });
    expect(splitDraftBody({ contentType: 'text', content: '' })).toEqual({
      text: '',
      quote: '',
      plainText: true,
    });
  });
});
