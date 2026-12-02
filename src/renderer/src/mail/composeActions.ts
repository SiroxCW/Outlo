import { useSyncExternalStore } from 'react';

// What the ribbon does with the draft the user writes. Only one draft is written at a time: the
// editor that opened last, or had the focus last, is the one.
export interface ComposeActions {
  // The account the draft is written from.
  accountId: number;
  attachFiles(): void;
  insertPictures(): void;
  insertLink(): void;
  // Puts the HTML of a signature in where the cursor is.
  insertSignature(html: string): void;
  // Written as plain text, which has no links and no pictures in the text.
  plainText: boolean;
  // Writes the draft as plain text, or as HTML again.
  switchFormat(): void;
}

let active: ComposeActions | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export function setActiveCompose(actions: ComposeActions): void {
  if (active === actions) return;
  active = actions;
  notify();
}

export function clearActiveCompose(actions: ComposeActions): void {
  if (active !== actions) return;
  active = undefined;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useActiveCompose(): ComposeActions | undefined {
  return useSyncExternalStore(subscribe, () => active);
}
