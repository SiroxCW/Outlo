import { Menu } from 'electron';

// The menu of the app, which stays hidden. It is there for its keys only: Electron's own menu
// reloads the page on Ctrl+R and quits on Ctrl+Q, keys the app uses as Outlook does.
export function installMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'View',
        submenu: [
          { role: 'toggleDevTools' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { role: 'togglefullscreen' },
        ],
      },
    ]),
  );
}
