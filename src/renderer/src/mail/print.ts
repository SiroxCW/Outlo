import type { Address, Attachment, Message, PrintResult } from '@shared/api';
import { t } from '../i18n';
import { lightTheme } from '../theme';
import { formatFullDate } from './format';
import { prepareMail } from './sanitize';

// A person as Outlook prints them: the name with the address, or what there is of the two.
function person(address: Address): string {
  const name = address.name.trim();
  const email = address.address.trim();
  return name && email && name !== email ? `${name} <${email}>` : name || email;
}

// The header Outlook prints above a message: the subject, then who wrote it to whom and when,
// and which files came with it. Made of text only, with its own styles.
function printHeader(message: Message, attachments: Attachment[]): HTMLElement {
  const header = document.createElement('div');
  header.setAttribute(
    'style',
    "margin: 0 0 16px; padding-bottom: 12px; border-bottom: 1px solid #d1d1d1; color: #242424; font: 14px/1.5 'Segoe UI', system-ui, sans-serif;",
  );
  const subject = document.createElement('div');
  subject.setAttribute('style', 'margin-bottom: 8px; font-size: 20px; font-weight: 600;');
  subject.textContent = message.subject || t('reading.noSubject');
  header.append(subject);
  const lines: [string, string][] = [
    [t('print.from'), person(message.from)],
    [t('print.sent'), formatFullDate(message.receivedAt)],
    [t('reading.to'), message.to.map(person).join('; ')],
    [t('reading.cc'), message.cc.map(person).join('; ')],
    [t('print.attachments'), attachments.map((attachment) => attachment.name).join('; ')],
  ];
  for (const [label, value] of lines) {
    if (!value) continue;
    const line = document.createElement('div');
    const name = document.createElement('span');
    name.setAttribute('style', 'font-weight: 600;');
    name.textContent = `${label} `;
    line.append(name, value);
    header.append(line);
  }
  return header;
}

// The page that prints a message: its text as the reading pane shows it, always on white, with
// the pictures from the internet the user chose to see. Attachments are the files listed apart
// from the text. Undefined while there is no text.
export function printPage(
  message: Message,
  remoteImages: Record<string, string> | null,
  attachments: Attachment[],
): string | undefined {
  if (!message.body) return undefined;
  return prepareMail(message.body, {
    inlineImages: message.inlineImages,
    remoteImages,
    textColor: lightTheme.colorNeutralForeground1,
    linkColor: lightTheme.colorBrandForegroundLink,
    backgroundColor: lightTheme.colorNeutralBackground1,
    dark: false,
    lightPage: true,
    print: {
      title: message.subject || t('reading.noSubject'),
      header: printHeader(message, attachments),
    },
  }).page;
}

// Opens the print dialog of the system for a message.
export async function printMessage(
  message: Message,
  remoteImages: Record<string, string> | null,
  attachments: Attachment[],
): Promise<PrintResult> {
  const page = printPage(message, remoteImages, attachments);
  return page ? window.outlo.window.print(page) : { status: 'cancelled' };
}
