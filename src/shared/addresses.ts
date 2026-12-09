import type { Address } from './api';

// What passes as an email address where the user types one: something before and after an @,
// with a dot in the domain, and nothing that would split it into several.
const VALID = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

export function isValidAddress(address: string): boolean {
  return VALID.test(address);
}

// Addresses as people type or paste them: "Name <address>" or the address alone, separated by
// semicolons, commas or lines. A comma in quotes, as in "Berg, Anna", belongs to the name.
export function parseAddresses(text: string): Address[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let bracket = false;
  for (const char of text) {
    if (char === '"' && !bracket) quoted = !quoted;
    else if (char === '<' && !quoted) bracket = true;
    else if (char === '>' && !quoted) bracket = false;
    if (!quoted && !bracket && (char === ';' || char === ',' || char === '\n')) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => {
      const named = /^(.*?)\s*<([^<>]+)>$/.exec(part);
      if (!named) return { name: '', address: part };
      return { name: named[1]!.replace(/^"|"$/g, '').trim(), address: named[2]!.trim() };
    });
}
