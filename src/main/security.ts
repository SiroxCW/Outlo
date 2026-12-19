import { shell, type Session, type WebContents } from 'electron';
import { WINDOW_OPEN_MAILTO } from '@shared/api';
import { isSafeExternalUrl, parseMailtoUrl } from '@shared/links';
import { DEV_CONTENT_SECURITY_POLICY } from './csp';
import { watchLinks } from './page-links';
import { isDevServer, isRendererUrl, rendererUrl } from './renderer-site';

export function hardenSession(session: Session): void {
  // The UI needs no camera, location or similar. Grant nothing until a feature asks for it.
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);

  if (isDevServer) {
    session.webRequest.onHeadersReceived(
      { urls: [`${new URL(rendererUrl).origin}/*`] },
      (details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [DEV_CONTENT_SECURITY_POLICY],
          },
        });
      },
    );
  }
}

function openMailto(contents: WebContents, url: string): boolean {
  const mailto = parseMailtoUrl(url);
  if (!mailto) return false;
  if (isRendererUrl(contents.getURL())) contents.send(WINDOW_OPEN_MAILTO, mailto);
  return true;
}

export function hardenWebContents(contents: WebContents): void {
  // What a click on a link does: a mail link opens a new mail in the app, a web address the
  // system browser.
  const open = (url: string) => {
    if (!openMailto(contents, url) && isSafeExternalUrl(url)) void shell.openExternal(url);
  };

  contents.on('will-navigate', (event, url) => {
    if (isRendererUrl(url)) return;
    event.preventDefault();
    openMailto(contents, url);
  });

  contents.on('will-frame-navigate', (details) => {
    if (openMailto(contents, details.url)) details.preventDefault();
  });

  contents.setWindowOpenHandler(({ url }) => {
    open(url);
    return { action: 'deny' };
  });
  watchLinks(contents, open);

  contents.on('will-attach-webview', (event) => event.preventDefault());
}
