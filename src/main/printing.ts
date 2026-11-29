import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  session,
  type SaveDialogOptions,
  type Session,
  type WebContents,
} from 'electron';
import { MAX_PRINT_PAGE, WINDOW_PRINT, type PrintResult } from '@shared/api';
import { safeFileName } from '@shared/files';
import { createLog } from '@shared/log';
import { paperFor } from './paper';
import { isTrustedSender } from './renderer-site';
import { hardenSession } from './security';

// A message is printed from a window nobody sees, in a session of its own that keeps nothing.
// The page was cleaned by the app and allows itself no scripts and no network; here scripts are
// off as well, and every request but the page itself is refused.
const SCHEME = 'outlo-print';
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";
const log = createLog('print');

const pages = new Map<string, string>();
let printSession: Session | undefined;
let printing = false;

function sessionForPrinting(): Session {
  if (printSession) return printSession;
  const created = session.fromPartition('print');
  hardenSession(created);
  created.protocol.handle(SCHEME, (request) => {
    const page = pages.get(new URL(request.url).pathname);
    if (page === undefined) return new Response(null, { status: 404 });
    return new Response(page, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': POLICY },
    });
  });
  created.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !details.url.startsWith(`${SCHEME}:`) && !details.url.startsWith('data:') }),
  );
  printSession = created;
  return created;
}

// Electron opens its print dialog only when the system knows a printer. Without one, the page
// is saved as a PDF, as Windows offers its own PDF printer.
async function saveAsPdf(
  contents: WebContents,
  parent: BrowserWindow | null,
): Promise<PrintResult> {
  const title = contents.getTitle();
  const name = safeFileName(!title || title.startsWith(`${SCHEME}:`) ? 'Message' : title);
  const options: SaveDialogOptions = {
    title: 'No printer is set up. Save as PDF',
    defaultPath: join(app.getPath('documents'), `${name}.pdf`),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  };
  const { canceled, filePath } = parent
    ? await dialog.showSaveDialog(parent, options)
    : await dialog.showSaveDialog(options);
  if (canceled || !filePath) return { status: 'cancelled' };
  const pdf = await contents.printToPDF({
    printBackground: true,
    pageSize: paperFor(app.getSystemLocale()),
  });
  await writeFile(filePath, pdf);
  log.info('Saved as PDF, as no printer is set up');
  return { status: 'done' };
}

async function print(page: string, parent: BrowserWindow | null): Promise<PrintResult> {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      session: sessionForPrinting(),
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  const id = randomUUID();
  pages.set(id, page);
  try {
    await window.loadURL(`${SCHEME}:${id}`);
    pages.delete(id);
    if ((await window.webContents.getPrintersAsync()).length === 0) {
      return await saveAsPdf(window.webContents, parent);
    }
    const [printed, reason] = await new Promise<[boolean, string]>((resolve) =>
      window.webContents.print({ silent: false, printBackground: true }, (success, failure) =>
        resolve([success, failure]),
      ),
    );
    if (printed) return { status: 'done' };
    if (/cancel/i.test(reason)) return { status: 'cancelled' };
    log.warn('Not printed', { reason });
    return { status: 'failed', message: reason };
  } finally {
    pages.delete(id);
    window.destroy();
  }
}

export function handlePrintRequests(): void {
  ipcMain.handle(WINDOW_PRINT, async (event, page: unknown): Promise<PrintResult> => {
    if (!isTrustedSender(event) || typeof page !== 'string' || page.length > MAX_PRINT_PAGE) {
      return { status: 'failed', message: 'Not allowed' };
    }
    // One at a time: the dialog of the first is still open.
    if (printing) return { status: 'cancelled' };
    printing = true;
    try {
      return await print(page, BrowserWindow.fromWebContents(event.sender));
    } catch (error) {
      log.warn('Printing failed', {}, error);
      return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
    } finally {
      printing = false;
    }
  });
}
