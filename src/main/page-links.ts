import { BrowserWindow, clipboard, Menu, type WebContents } from 'electron';
import { WINDOW_LINK_HOVERED } from '@shared/api';
import { createLog } from '@shared/log';
import { linkChoices, shownAddress } from './link-info';

const log = createLog('links');

// Gives the links of a page what a browser gives them: their address while the mouse is on
// them, and a menu on the right mouse button. Chromium tells which link it is, also inside the
// frame of a mail, which the app itself cannot look into. open is what a click on a link does.
export function watchLinks(contents: WebContents, open: (url: string) => void): void {
  contents.on('update-target-url', (_event, url) => {
    if (!contents.isDestroyed()) contents.send(WINDOW_LINK_HOVERED, shownAddress(url));
  });

  contents.on('context-menu', (_event, params) => {
    const choices = linkChoices(params.linkURL);
    if (choices.length === 0) return;
    const menu = Menu.buildFromTemplate(
      choices.map((choice) => ({
        label: choice.label,
        click: () => {
          if ('open' in choice) open(choice.open);
          else {
            clipboard
              .writeText(choice.copy)
              .catch((error: unknown) => log.warn('Could not copy a link', {}, error));
          }
        },
      })),
    );
    menu.popup({ window: BrowserWindow.fromWebContents(contents) ?? undefined });
  });
}
