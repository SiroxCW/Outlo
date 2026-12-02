import type { Address, DraftKind, MessageBody } from '@shared/api';
import { htmlToPlainText, plainTextToHtml } from '@shared/plain-text';
import { htmlToText } from './text';

// How drafts are put together: their subject, recipients and quote when they answer or forward a
// message, and the HTML that goes to the provider. The words are English, like the rest of the
// app for now.

const PREFIXES: Record<Exclude<DraftKind, 'new'>, { add: string; known: RegExp }> = {
  reply: { add: 'RE: ', known: /^re:/i },
  replyAll: { add: 'RE: ', known: /^re:/i },
  forward: { add: 'FW: ', known: /^(fw|fwd):/i },
};
const PREVIEW_LENGTH = 255;
// The look of the text the user writes, as Outlook sends it.
const TEXT_STYLE = 'font-family: Aptos, Calibri, Helvetica, sans-serif; font-size: 12pt;';

export interface QuotedMessage {
  subject: string;
  from: Address;
  to: Address[];
  cc: Address[];
  receivedAt: number;
}

// As in Outlook, a prefix that is there already is not added again.
export function responseSubject(kind: Exclude<DraftKind, 'new'>, subject: string): string {
  const prefix = PREFIXES[kind];
  return prefix.known.test(subject.trim()) ? subject : prefix.add + subject;
}

const same = (a: Address, b: string) => a.address.toLowerCase() === b.toLowerCase();

// Who a reply goes to. A reply to the user's own message goes to the people it went to.
export function responseRecipients(
  kind: Exclude<DraftKind, 'new'>,
  source: QuotedMessage,
  ownAddress: string,
): { to: Address[]; cc: Address[] } {
  if (kind === 'forward') return { to: [], cc: [] };
  const fromMe = same(source.from, ownAddress);
  if (kind === 'reply') return { to: fromMe ? source.to : [source.from], cc: [] };
  const seen = new Set<string>();
  const keep = (list: Address[]) =>
    list.filter((entry) => {
      const key = entry.address.toLowerCase();
      if (!key || seen.has(key) || same(entry, ownAddress)) return false;
      seen.add(key);
      return true;
    });
  const to = keep(fromMe ? source.to : [source.from, ...source.to]);
  return { to: fromMe && to.length === 0 ? [source.from] : to, cc: keep(source.cc) };
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatPeople(list: Address[]): string {
  return list
    .map((entry) => (entry.name ? `${entry.name} <${entry.address}>` : entry.address))
    .join('; ');
}

function formatSent(time: number): string {
  const date = new Date(time);
  const day = date.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  return `${day} ${date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
}

// The inside of the body of an HTML mail, and the styles from its head, which its classes need.
function htmlParts(html: string): { styles: string; content: string } {
  const head = /<head[\s>][\s\S]*?<\/head>/i.exec(html)?.[0] ?? '';
  const styles = head.match(/<style[\s>][\s\S]*?<\/style>/gi) ?? [];
  const body = /<body[^>]*>([\s\S]*?)(<\/body>|$)/i.exec(html);
  return {
    styles: styles.join(''),
    content: body ? body[1]! : html.replace(/<\/?(html|head)[^>]*>/gi, ''),
  };
}

function innerHtml(html: string): string {
  const { styles, content } = htmlParts(html);
  return styles + content;
}

// The earlier message below a reply or forward, as Outlook writes it: a line, who wrote it to
// whom and when, and the message. Without a stored text its beginning has to do. The header has
// no colour of its own, so the quote follows the dark mode wherever the quoted message does.
export function buildQuote(
  source: QuotedMessage,
  body: MessageBody | null,
  preview: string,
): string {
  const line = (label: string, value: string) => `<b>${label}:</b> ${escapeHtml(value)}<br>`;
  const header =
    line('From', formatPeople([source.from])) +
    line('Sent', formatSent(source.receivedAt)) +
    line('To', formatPeople(source.to)) +
    (source.cc.length > 0 ? line('Cc', formatPeople(source.cc)) : '') +
    `<b>Subject:</b> ${escapeHtml(source.subject)}`;
  const content =
    body?.contentType === 'html'
      ? innerHtml(body.content)
      : escapeHtml(body?.content ?? preview).replace(/\r?\n/g, '<br>');
  return (
    '<hr style="display:inline-block;width:98%" tabindex="-1">' +
    '<div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" style="font-size:11pt">' +
    `${header}</font><div>&nbsp;</div></div><div>${content}</div>`
  );
}

// Where the earlier message begins in an answer or forward: the marks Outlook puts before it,
// which this app writes as well. In plain text, Outlook puts a line of underscores.
const QUOTE_START =
  /<div\b[^>]*\bid="?(appendonsend|divRplyFwdMsg|mail-editor-reference-message-container)\b|<hr\b[^>]*>(?=\s*<div\b[^>]*\bid="?divRplyFwdMsg\b)/i;
const TEXT_QUOTE_START = /^_{10,}[ \t]*$/m;

// A draft written elsewhere, taken apart as the editor needs it: what the user wrote, and the
// earlier message below it, which stays as it is. A draft in plain text stays plain text.
export function splitDraftBody(body: MessageBody): {
  text: string;
  quote: string;
  plainText: boolean;
} {
  if (body.contentType === 'text') {
    const content = body.content.replace(/\r\n/g, '\n');
    const start = TEXT_QUOTE_START.exec(content)?.index ?? content.length;
    return {
      text: content.slice(0, start).trimEnd(),
      quote: content.slice(start),
      plainText: true,
    };
  }
  const { styles, content } = htmlParts(body.content);
  const start = QUOTE_START.exec(content)?.index;
  if (start === undefined) return { text: content.trim(), quote: '', plainText: false };
  return {
    // Without the empty lines before the quote, which go back in when it is saved.
    text: content.slice(0, start).replace(/(\s|<br\s*\/?>)+$/i, ''),
    quote: styles + content.slice(start),
    plainText: false,
  };
}

// A draft in the other format. Plain text loses the formatting and the pictures. The quote of
// plain text becomes HTML behind the mark of Outlook, so it is found again as the quote.
export function convertDraft(
  text: string,
  quote: string,
  plainText: boolean,
): { text: string; quote: string } {
  if (plainText) return { text: htmlToPlainText(text), quote: htmlToPlainText(quote) };
  return {
    text: plainTextToHtml(text),
    quote: quote === '' ? '' : `<div id="appendonsend"></div>${plainTextToHtml(quote)}`,
  };
}

// The editor writes paragraphs without spacing in between, and an empty one for an empty line.
// Mail programs give paragraphs a margin and let empty ones collapse, so both are made explicit.
function mailParagraphs(text: string): string {
  return text.replace(/<p>/g, '<p style="margin: 0">').replace(/(<p[^>]*>)<\/p>/g, '$1<br></p>');
}

// The whole body as it goes to the provider. In plain text, as Outlook writes it: the text, an
// empty line and the quote, which starts with its line of underscores.
export function draftBody(text: string, quote: string, plainText: boolean): MessageBody {
  if (!plainText) return { contentType: 'html', content: draftHtml(text, quote) };
  return { contentType: 'text', content: quote === '' ? text : `${text}\n\n${quote}` };
}

export function draftHtml(text: string, quote: string): string {
  return (
    '<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head>' +
    `<body><div style="${TEXT_STYLE}">${mailParagraphs(text)}</div>` +
    (quote ? `<br>${quote}` : '') +
    '</body></html>'
  );
}

// The beginning of the text, for the list. The provider makes its own when it has the draft.
export function draftPreview(text: string, quote: string, plainText = false): string {
  if (plainText) {
    return `${text}\n${quote}`.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LENGTH);
  }
  const kept = ['&amp;', '&lt;', '&gt;', '&quot;', '&#39;'];
  const signs = ['&', '<', '>', '"', "'"];
  // The few signs the editor writes as entities are kept through the conversion to text.
  const marked = (text + '\n' + quote).replace(/&(amp|lt|gt|quot|#39);/g, (entity) =>
    String.fromCharCode(0xe000 + kept.indexOf(entity)),
  );
  return htmlToText(marked)
    .replace(/[-]/g, (sign) => signs[sign.charCodeAt(0) - 0xe000]!)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PREVIEW_LENGTH);
}
