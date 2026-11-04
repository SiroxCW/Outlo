// What passes as an email address where the user types one: something before and after an @,
// with a dot in the domain, and nothing that would split it into several.
const VALID = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

export function isValidAddress(address: string): boolean {
  return VALID.test(address);
}
