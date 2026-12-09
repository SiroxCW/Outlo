import type { Address } from '@shared/api';
import { isValidAddress, parseAddresses } from '@shared/addresses';

export { isValidAddress, parseAddresses };

// Whether Enter takes a suggestion for what was typed: while that is no complete address, or
// when the suggested address goes on from it. A new address typed in full stays as typed.
export function takesSuggestion(typed: string, person: Address): boolean {
  const text = typed.trim().toLowerCase();
  return !isValidAddress(text) || person.address.toLowerCase().startsWith(text);
}

// Whether a typed separator ends the address, or belongs to a name in quotes.
export function endsAddress(text: string): boolean {
  return (text.match(/"/g) ?? []).length % 2 === 0;
}
