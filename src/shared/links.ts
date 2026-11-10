const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

// Only these may be handed to the system. Anything else (file:, javascript:, custom schemes) is dropped.
export function isSafeExternalUrl(url: string): boolean {
  try {
    return EXTERNAL_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

// The address the user typed for a link, made complete: a web address without "https://" gets
// it, an email address becomes a mail link. Null for anything that may not be a link.
export function toLinkUrl(input: string): string | null {
  const value = input.trim();
  if (value === '' || /\s/.test(value)) return null;
  const candidate =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^mailto:/i.test(value)
      ? value
      : /^[^@/:]+@[^@/:]+\.[^@/:]+$/.test(value)
        ? `mailto:${value}`
        : `https://${value}`;
  return isSafeExternalUrl(candidate) ? candidate : null;
}
