// The address of the link under the mouse: how long the mouse rests on a link before it shows,
// how long it stays after the mouse left, and how long it fades in and out. In milliseconds.
export const SHOW_DELAY = 300;
export const HIDE_DELAY = 150;
export const FADE = 200;

export interface HoveredLinkPace {
  // The address of the link under the mouse now. Empty when there is none.
  report(address: string): void;
  stop(): void;
}

// Decides when the address shows and goes. It waits until the mouse rests on a link, so a
// mouse that only passes over links shows nothing. An address that is there changes at once
// from link to link, and stays for a moment after the mouse left, so it does not flicker.
export function paceHoveredLink(
  show: (address: string) => void,
  hide: () => void,
): HoveredLinkPace {
  let shown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    report(address) {
      clearTimeout(timer);
      timer = undefined;
      if (address !== '') {
        const reveal = () => {
          shown = true;
          show(address);
        };
        if (shown) reveal();
        else timer = setTimeout(reveal, SHOW_DELAY);
      } else if (shown) {
        timer = setTimeout(() => {
          shown = false;
          hide();
        }, HIDE_DELAY);
      }
    },
    stop() {
      clearTimeout(timer);
    },
  };
}
