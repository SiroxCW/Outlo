// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandOf, isTyping, keysOf, useShortcuts, withKeys, type Command } from './shortcuts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = '';
});

const press = (
  key: string,
  modifiers: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {},
) => ({
  key,
  ctrlKey: modifiers.ctrl ?? false,
  shiftKey: modifiers.shift ?? false,
  altKey: modifiers.alt ?? false,
  metaKey: false,
});

describe('keyboard shortcuts', () => {
  it('knows the keys of Outlook, with Ctrl+F searching and Ctrl+Shift+F forwarding', () => {
    const cases: [ReturnType<typeof press>, Command][] = [
      [press('n', { ctrl: true }), 'newMail'],
      [press('r', { ctrl: true }), 'reply'],
      [press('R', { ctrl: true, shift: true }), 'replyAll'],
      [press('F', { ctrl: true, shift: true }), 'forward'],
      [press('f', { ctrl: true }), 'search'],
      [press('e', { ctrl: true }), 'search'],
      [press('F3'), 'search'],
      [press('F9'), 'refresh'],
      [press('Delete'), 'delete'],
      [press('Backspace'), 'archive'],
      [press('q', { ctrl: true }), 'read'],
      [press('u', { ctrl: true }), 'unread'],
      [press('Insert'), 'flag'],
      [press('V', { ctrl: true, shift: true }), 'move'],
      [press('.', { ctrl: true }), 'next'],
      [press(',', { ctrl: true }), 'previous'],
      [press('Enter', { ctrl: true }), 'send'],
      [press('K', { ctrl: true }), 'link'],
    ];
    for (const [key, command] of cases) expect(commandOf(key, false), command).toBe(command);
    // Other modifiers, AltGr among them, and plain letters do nothing.
    expect(commandOf(press('r', { ctrl: true, alt: true }), false)).toBeUndefined();
    expect(commandOf({ ...press('r', { ctrl: true }), metaKey: true }, false)).toBeUndefined();
    expect(commandOf(press('r'), false)).toBeUndefined();
    expect(commandOf(press('Delete', { shift: true }), false)).toBeUndefined();
  });

  it('leaves the keys a field needs to the field while the user types', () => {
    for (const key of [
      press('Delete'),
      press('Backspace'),
      press('u', { ctrl: true }),
      press('V', { ctrl: true, shift: true }),
      press('r', { ctrl: true }),
    ]) {
      expect(commandOf(key, true), key.key).toBeUndefined();
    }
    expect(commandOf(press('n', { ctrl: true }), true)).toBe('newMail');
    expect(commandOf(press('f', { ctrl: true }), true)).toBe('search');
    expect(commandOf(press('Enter', { ctrl: true }), true)).toBe('send');
  });

  it('names the keys as the tooltips show them', () => {
    expect(keysOf('replyAll')).toBe('Ctrl+Shift+R');
    expect(keysOf('search')).toBe('Ctrl+F');
    expect(keysOf('flag')).toBe('Insert');
    expect(keysOf('send')).toBe('Ctrl+Enter');
    expect(withKeys('Read / Unread', 'read', 'unread')).toBe('Read / Unread (Ctrl+Q, Ctrl+U)');
  });

  it('counts fields, the text editor and everything in a draft as typing', () => {
    document.body.innerHTML = `
      <input id="field"><textarea id="area"></textarea><div id="text" contenteditable="true"></div>
      <div data-writing=""><button id="discard"></button></div><button id="plain"></button>`;
    const byId = (id: string) => document.getElementById(id);
    // jsdom does not work out what is editable.
    Object.defineProperty(byId('text'), 'isContentEditable', { value: true });
    for (const id of ['field', 'area', 'text', 'discard']) {
      expect(isTyping(byId(id)), id).toBe(true);
    }
    expect(isTyping(byId('plain'))).toBe(false);
    expect(isTyping(null)).toBe(false);
  });

  it('runs the handler of a key pressed anywhere, but not in dialogs and menus', () => {
    const handlers = { reply: vi.fn(), next: vi.fn(), newMail: vi.fn() };
    function Keys() {
      useShortcuts(handlers);
      return null;
    }
    root = createRoot(document.body.appendChild(document.createElement('div')));
    act(() => root!.render(createElement(Keys)));
    document.body.insertAdjacentHTML(
      'beforeend',
      '<button id="plain"></button><div role="dialog"><button id="inDialog"></button></div><input id="field">',
    );
    const send = (id: string, init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      document.getElementById(id)!.dispatchEvent(event);
      return event;
    };

    const event = send('plain', { key: 'r', ctrlKey: true });
    expect(handlers.reply).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    send('inDialog', { key: 'r', ctrlKey: true });
    send('field', { key: 'r', ctrlKey: true });
    expect(handlers.reply).toHaveBeenCalledTimes(1);
    // A key someone else took already, and one without a handler here, are left alone.
    const taken = new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, cancelable: true });
    taken.preventDefault();
    window.dispatchEvent(taken);
    expect(handlers.reply).toHaveBeenCalledTimes(1);
    expect(send('plain', { key: 'Delete' }).defaultPrevented).toBe(false);

    // Held down, only moving through the list goes on.
    send('field', { key: 'n', ctrlKey: true });
    send('field', { key: 'n', ctrlKey: true, repeat: true });
    expect(handlers.newMail).toHaveBeenCalledTimes(1);
    send('plain', { key: '.', ctrlKey: true });
    send('plain', { key: '.', ctrlKey: true, repeat: true });
    expect(handlers.next).toHaveBeenCalledTimes(2);
  });
});
