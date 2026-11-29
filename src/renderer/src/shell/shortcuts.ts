import { useEffect, useRef } from 'react';

// The keyboard shortcuts of Outlook for Windows. Ctrl+F searches, as in most apps, and not
// forwards as in Outlook; Forward is Ctrl+Shift+F instead. Send and Link belong to the editor.
export type Command =
  | 'send'
  | 'link'
  | 'newMail'
  | 'search'
  | 'refresh'
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'delete'
  | 'archive'
  | 'read'
  | 'unread'
  | 'flag'
  | 'move'
  | 'print'
  | 'next'
  | 'previous';

interface Binding {
  command: Command;
  key: string;
  ctrl?: boolean;
  shift?: boolean;
  // Also while the user types in a field. The others would take keys the field needs.
  typing?: boolean;
}

// The first binding of a command is the one the interface shows.
const BINDINGS: Binding[] = [
  { command: 'send', key: 'Enter', ctrl: true, typing: true },
  { command: 'link', key: 'k', ctrl: true, typing: true },
  { command: 'newMail', key: 'n', ctrl: true, typing: true },
  { command: 'search', key: 'f', ctrl: true, typing: true },
  { command: 'search', key: 'e', ctrl: true, typing: true },
  { command: 'search', key: 'F3', typing: true },
  { command: 'refresh', key: 'F9', typing: true },
  { command: 'reply', key: 'r', ctrl: true },
  { command: 'replyAll', key: 'r', ctrl: true, shift: true },
  { command: 'forward', key: 'f', ctrl: true, shift: true },
  { command: 'delete', key: 'Delete' },
  { command: 'archive', key: 'Backspace' },
  { command: 'read', key: 'q', ctrl: true },
  { command: 'unread', key: 'u', ctrl: true },
  { command: 'flag', key: 'Insert' },
  { command: 'move', key: 'v', ctrl: true, shift: true },
  { command: 'print', key: 'p', ctrl: true },
  { command: 'next', key: '.', ctrl: true },
  { command: 'previous', key: ',', ctrl: true },
];

// Held down, only these go on.
const REPEATING: ReadonlySet<Command> = new Set(['next', 'previous']);

export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export function commandOf(press: KeyPress, typing: boolean): Command | undefined {
  // Alt and the Super key belong to the desktop, and AltGr types signs on many layouts.
  if (press.altKey || press.metaKey) return undefined;
  const key = press.key.length === 1 ? press.key.toLowerCase() : press.key;
  return BINDINGS.find(
    (binding) =>
      binding.key === key &&
      Boolean(binding.ctrl) === press.ctrlKey &&
      Boolean(binding.shift) === press.shiftKey &&
      (!typing || binding.typing),
  )?.command;
}

// The keys of a command as the interface shows them, like "Ctrl+Shift+R".
export function keysOf(command: Command): string {
  const binding = BINDINGS.find((entry) => entry.command === command)!;
  const key = binding.key.length === 1 ? binding.key.toUpperCase() : binding.key;
  return [binding.ctrl && 'Ctrl', binding.shift && 'Shift', key].filter(Boolean).join('+');
}

// A label with the keys that do the same, as Outlook shows them in its tooltips.
export const withKeys = (label: string, ...commands: Command[]) =>
  `${label} (${commands.map(keysOf).join(', ')})`;

// Within a draft, its buttons count as part of writing too: Backspace there must not archive.
export function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
      target.closest('[data-writing]') !== null)
  );
}

// Dialogs and menus have keys of their own, and what lies behind them waits.
const OWN_KEYS = '[role="dialog"], [role="alertdialog"], [role="menu"]';

// Runs the handler of a shortcut pressed anywhere in the window. Several parts of the
// interface each handle their own commands.
export function useShortcuts(handlers: Partial<Record<Command, () => void>>): void {
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest(OWN_KEYS)) return;
      const command = commandOf(event, isTyping(event.target));
      const handler = command && latest.current[command];
      if (!handler || (event.repeat && !REPEATING.has(command))) return;
      event.preventDefault();
      handler();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
