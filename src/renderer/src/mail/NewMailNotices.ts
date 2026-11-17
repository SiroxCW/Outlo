import { useEffect, useRef } from 'react';
import type { DesktopNotice, MessageSummary, NotifyChoice } from '@shared/api';
import { t } from '../i18n';
import { playChime } from './chime';

// More new messages at once than this make one notice that counts them.
export const MAX_SINGLE_NOTICES = 3;
// The pages of one check arrive one after the other. What comes within this time is one batch.
export const GATHER_MS = 1000;
const PREVIEW_LENGTH = 200;

const sender = (message: MessageSummary) =>
  message.from.name || message.from.address || t('notify.unknownSender');
const subject = (message: MessageSummary) => message.subject || t('reading.noSubject');

// The notices for new mail, as the user chose. A notice names the sender and shows the subject
// and the start of the text, as in Outlook. Oldest first, so the newest ends up on top.
export function noticesFor(messages: MessageSummary[], choice: NotifyChoice): DesktopNotice[] {
  const chosen = messages
    .filter(
      (message) =>
        !message.isRead && (choice === 'all' || (choice === 'focused' && message.isFocused)),
    )
    .sort((a, b) => b.receivedAt - a.receivedAt);
  if (chosen.length > MAX_SINGLE_NOTICES) {
    return [
      {
        title: t('notify.many').replace('{count}', String(chosen.length)),
        body: chosen
          .slice(0, MAX_SINGLE_NOTICES)
          .map((message) => `${sender(message)}: ${subject(message)}`)
          .join('\n'),
        target: { accountId: chosen[0]!.accountId },
      },
    ];
  }
  return chosen.reverse().map((message) => ({
    title: sender(message),
    body: [subject(message), message.preview.slice(0, PREVIEW_LENGTH)].filter(Boolean).join('\n'),
    target: { messageId: message.id },
  }));
}

// Announces new mail on the desktop, with the chime unless the desktop is set not to disturb.
export function useNewMailNotices(choice: NotifyChoice, sound: boolean): void {
  const chosen = useRef({ choice, sound });
  useEffect(() => {
    chosen.current = { choice, sound };
  });
  useEffect(() => {
    let gathered: MessageSummary[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const announce = async () => {
      timer = undefined;
      const notices = noticesFor(gathered, chosen.current.choice);
      gathered = [];
      if (notices.length === 0) return;
      const { quiet } = await window.outlo.notifications.show(notices);
      if (chosen.current.sound && !quiet) playChime();
    };
    const stop = window.outlo.subscribe((event) => {
      if (event.type !== 'mail.arrived') return;
      gathered.push(...event.payload.messages);
      timer ??= setTimeout(() => void announce(), GATHER_MS);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, []);
}
