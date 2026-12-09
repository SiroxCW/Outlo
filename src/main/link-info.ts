import { isSafeExternalUrl, parseMailtoUrl } from '@shared/links';

// Longer addresses are cut. The start is what tells where a link leads.
export const MAX_SHOWN_ADDRESS = 2000;

// The address of a link as it is shown while the mouse is on it. A name and password in front
// of the host are left out, as browsers do: they make an address read like another one
// ("https://bank.example@evil.example").
export function shownAddress(url: string): string {
  let shown = url;
  try {
    const parsed = new URL(url);
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = '';
      parsed.password = '';
      shown = parsed.href;
    }
  } catch {
    // Not an address the app can read. It is shown as it is.
  }
  return shown.slice(0, MAX_SHOWN_ADDRESS);
}

export type LinkChoice = { label: string; open: string } | { label: string; copy: string };

// What the menu of a link offers. Nothing for a link the app does not open either.
export function linkChoices(url: string): LinkChoice[] {
  if (!isSafeExternalUrl(url)) return [];
  const mailto = parseMailtoUrl(url);
  if (!mailto) {
    return [
      { label: 'Open link', open: url },
      { label: 'Copy link', copy: url },
    ];
  }
  const addresses = mailto.to.map((entry) => entry.address).join(', ');
  return [
    { label: 'New mail', open: url },
    addresses === ''
      ? { label: 'Copy link', copy: url }
      : { label: 'Copy email address', copy: addresses },
  ];
}
