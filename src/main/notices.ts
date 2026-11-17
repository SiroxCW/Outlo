import {
  MAX_NOTICE_BODY,
  MAX_NOTICE_TITLE,
  type DesktopNotice,
  type NoticeTarget,
} from '@shared/api';

// The most notices one request may show.
export const MAX_NOTICES = 5;

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function readTarget(value: unknown): NoticeTarget | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { messageId, accountId } = value as Record<string, unknown>;
  if (isId(messageId)) return { messageId };
  if (isId(accountId)) return { accountId };
  return undefined;
}

// The notices the UI asked for, as far as they make sense. Long text is cut.
export function readNotices(value: unknown): DesktopNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: DesktopNotice[] = [];
  for (const entry of value.slice(0, MAX_NOTICES)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { title, body, target } = entry as Record<string, unknown>;
    const checked = readTarget(target);
    if (typeof title !== 'string' || typeof body !== 'string' || !checked) continue;
    notices.push({
      title: title.slice(0, MAX_NOTICE_TITLE),
      body: body.slice(0, MAX_NOTICE_BODY),
      target: checked,
    });
  }
  return notices;
}

// Desktops read the text of a notice as simple markup. A subject like "Q&A <draft>" has to
// stay text.
export function escapeMarkup(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Answers of the desktop about "do not disturb". Plasma and others tell it on the notification
// service as "Inhibited", GNOME in its settings as "show-banners".
export const isInhibited = (answer: string) => /\btrue\b/.test(answer);
export const bannersOff = (answer: string) => answer.trim() === 'false';
