// Letter paper is used in these countries and regions, A4 everywhere else.
const LETTER = new Set(['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'PR']);

// The paper of the user's region, from a locale like "de-DE" or "en_US".
export function paperFor(locale: string): 'A4' | 'Letter' {
  const region = /[-_]([A-Za-z]{2})\b/.exec(locale)?.[1]?.toUpperCase();
  return region && LETTER.has(region) ? 'Letter' : 'A4';
}
