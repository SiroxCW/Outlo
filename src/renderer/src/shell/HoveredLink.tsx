import { makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { useEffect, useState } from 'react';
import { FADE, paceHoveredLink } from '@shared/hovered-link';
import { onForgetHoveredLink } from './hoveredLinkSignal';

const useStyles = makeStyles({
  bubble: {
    position: 'fixed',
    left: 0,
    bottom: 0,
    // Above the dialogs and menus of Fluent, which sit at 1000000.
    zIndex: 1000001,
    maxWidth: '60vw',
    padding: `2px ${tokens.spacingHorizontalS}`,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground2,
    backgroundColor: tokens.colorNeutralBackground1,
    borderTop: `1px solid ${tokens.colorNeutralStroke1}`,
    borderRight: `1px solid ${tokens.colorNeutralStroke1}`,
    borderTopRightRadius: tokens.borderRadiusMedium,
    pointerEvents: 'none',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: `${FADE}ms`,
    transitionTimingFunction: tokens.curveEasyEase,
  },
  visible: { opacity: 1 },
});

// Where the link under the mouse leads, at the lower left of the window, where a browser shows
// it. The main process tells it, also for a link in the frame of a mail. The address fades in
// once the mouse rested on the link, and keeps its text while it fades out.
export function HoveredLink() {
  const styles = useStyles();
  const [bubble, setBubble] = useState({ address: '', visible: false });

  useEffect(() => {
    const pace = paceHoveredLink(
      (address) => setBubble({ address, visible: true }),
      () => setBubble((old) => ({ ...old, visible: false })),
    );
    let hovered = '';
    const report = (address: string) => {
      hovered = address;
      pace.report(address);
    };
    const forget = () => {
      if (hovered !== '') report('');
    };
    // Chromium does not always say so when the mouse goes from a link in a frame of mail
    // straight to the app's own page, or out of the window. The page sees the mouse only where
    // it is on the page itself, so a move there that is not on a link ends the address.
    const moved = (event: MouseEvent) => {
      const { target } = event;
      if (hovered === '' || !(target instanceof Element)) return;
      if (target instanceof HTMLIFrameElement || target.closest('a[href]')) return;
      report('');
    };
    const stopHovered = window.outlo.window.onLinkHovered(report);
    const stopForget = onForgetHoveredLink(forget);
    document.addEventListener('mousemove', moved);
    document.documentElement.addEventListener('mouseleave', forget);
    return () => {
      pace.stop();
      stopHovered();
      stopForget();
      document.removeEventListener('mousemove', moved);
      document.documentElement.removeEventListener('mouseleave', forget);
    };
  }, []);

  return (
    <div className={mergeClasses(styles.bubble, bubble.visible && styles.visible)} aria-hidden>
      {bubble.address}
    </div>
  );
}
