import { contextBridge, ipcRenderer } from 'electron';
import { WEB_BADGE, WINDOW_LINK_HOVERED } from '@shared/api';
import { hoveredLinkBubble } from './hovered-link';
import { watchBadge } from './web-badge';

// The preload of the web views. It tells the app when Outlook marks new mail on its badge,
// before the page runs, and shows where the link under the mouse leads. The page gets nothing
// else of the app.
contextBridge.executeInMainWorld({
  func: watchBadge,
  args: [(count: number | null) => ipcRenderer.send(WEB_BADGE, count)],
});

const showHoveredLink = hoveredLinkBubble(document);
ipcRenderer.on(WINDOW_LINK_HOVERED, (_event, url: string) => showHoveredLink(url));
// The mouse left the page, for the app around it or for another window.
window.addEventListener('mouseout', (event) => {
  if (event.relatedTarget === null) showHoveredLink('');
});
