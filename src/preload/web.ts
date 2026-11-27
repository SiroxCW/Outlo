import { contextBridge, ipcRenderer } from 'electron';
import { WEB_BADGE } from '@shared/api';
import { watchBadge } from './web-badge';

// The preload of the web views. It tells the app when Outlook marks new mail on its badge,
// before the page runs. The page gets nothing else of the app.
contextBridge.executeInMainWorld({
  func: watchBadge,
  args: [(count: number | null) => ipcRenderer.send(WEB_BADGE, count)],
});
