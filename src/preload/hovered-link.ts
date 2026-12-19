import { FADE, paceHoveredLink } from '@shared/hovered-link';

// Shows where the link under the mouse leads, at the lower left of a web page, where a browser
// shows it. Outlook on the web leaves that to the browser, and a web view has no such bar.
// The text sits in a closed part of an element with a name of its own: the page can neither
// read it nor style it by a rule for other elements. The styles are set from script, which no
// rule of a page forbids.
const ELEMENT = 'outlo-hovered-link';

export function hoveredLinkBubble(document: Document): (url: string) => void {
  let host: HTMLElement | undefined;
  let text: HTMLElement | undefined;
  const pace = paceHoveredLink(
    (address) => {
      if (!host || !text) {
        host = document.createElement(ELEMENT);
        text = document.createElement('div');
        host.attachShadow({ mode: 'closed' }).append(text);
        host.setAttribute('aria-hidden', 'true');
        host.style.cssText =
          'all: initial; position: fixed; left: 0; bottom: 0; z-index: 2147483647; ' +
          'max-width: 60vw; pointer-events: none; color-scheme: light dark; ' +
          `opacity: 0; transition: opacity ${FADE}ms ease;`;
        text.style.cssText =
          'padding: 2px 8px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; ' +
          "font: 12px/1.5 'Segoe UI', system-ui, sans-serif; color: CanvasText; " +
          'background: Canvas; border: 1px solid GrayText; border-width: 1px 1px 0 0; ' +
          'border-radius: 0 4px 0 0;';
      }
      text.textContent = address;
      // The page may have taken the element out, or written itself anew.
      if (!host.isConnected) document.documentElement?.append(host);
      // Read once, so that an element that is new fades in as well.
      void host.offsetWidth;
      host.style.opacity = '1';
    },
    () => {
      if (host) host.style.opacity = '0';
    },
  );
  return pace.report;
}
