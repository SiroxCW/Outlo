import { execFile } from 'node:child_process';
import { BrowserWindow, ipcMain, Notification } from 'electron';
import { NOTIFY_OPEN, NOTIFY_SHOW, type NoticeTarget } from '@shared/api';
import icon from '../../resources/icons/256x256.png?asset';
import { bannersOff, escapeMarkup, isInhibited, readNotices } from './notices';
import { isRendererUrl, isTrustedSender } from './renderer-site';

// A notice JavaScript no longer knows about loses its clicks. They are kept until closed.
const showing = new Set<Notification>();

function ask(file: string, args: string[], answer: (text: string) => boolean): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 1000 }, (error, stdout) => resolve(!error && answer(stdout)));
  });
}

// Whether the desktop is set not to disturb. Where it cannot be asked, as inside a Flatpak
// without these tools, the answer is no.
async function doNotDisturb(): Promise<boolean> {
  const gnome = /gnome/i.test(process.env.XDG_CURRENT_DESKTOP ?? '');
  const answers = await Promise.all([
    ask(
      'gdbus',
      [
        'call',
        '--session',
        '--dest',
        'org.freedesktop.Notifications',
        '--object-path',
        '/org/freedesktop/Notifications',
        '--method',
        'org.freedesktop.DBus.Properties.Get',
        'org.freedesktop.Notifications',
        'Inhibited',
      ],
      isInhibited,
    ),
    gnome &&
      ask('gsettings', ['get', 'org.gnome.desktop.notifications', 'show-banners'], bannersOff),
  ]);
  return answers.some(Boolean);
}

// A click brings the window of the app to the front and tells it what to open.
function open(target: NoticeTarget): void {
  const window = BrowserWindow.getAllWindows().find(
    (entry) => !entry.isDestroyed() && isRendererUrl(entry.webContents.getURL()),
  );
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  window.webContents.send(NOTIFY_OPEN, target);
}

export function handleNotificationRequests(): void {
  ipcMain.handle(NOTIFY_SHOW, async (event, value: unknown) => {
    const notices = isTrustedSender(event) ? readNotices(value) : [];
    if (notices.length === 0 || !Notification.isSupported()) return { quiet: true };
    for (const notice of notices) {
      // The app plays its own sound, so the desktop plays none.
      const notification = new Notification({
        title: notice.title,
        body: escapeMarkup(notice.body),
        icon,
        silent: true,
      });
      notification.on('click', () => {
        showing.delete(notification);
        open(notice.target);
      });
      notification.on('close', () => showing.delete(notification));
      showing.add(notification);
      notification.show();
    }
    return { quiet: await doNotDisturb() };
  });
}
