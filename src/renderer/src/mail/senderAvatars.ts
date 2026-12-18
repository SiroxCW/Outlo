import { useEffect, useState } from 'react';
import type { Folder } from '@shared/api';

const MAX_CACHE = 500;
const BATCH_DELAY_MS = 50;
const MAX_BATCH = 40;

const cache = new Map<string, string | null>();
const queued = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
let timer: ReturnType<typeof setTimeout> | undefined;

function setCached(address: string, value: string | null): void {
  cache.set(address, value);
  if (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function notify(address: string): void {
  listeners.get(address)?.forEach((listener) => listener());
}

function flush(): void {
  timer = undefined;
  const batch = [...queued].slice(0, MAX_BATCH);
  for (const addr of batch) queued.delete(addr);
  if (queued.size > 0) timer = setTimeout(flush, BATCH_DELAY_MS);
  if (batch.length === 0 || typeof window.outlo?.request !== 'function') return;

  void window.outlo
    .request('avatars.fetch', { addresses: batch })
    .then((fetched) => {
      for (const addr of batch) {
        setCached(addr, fetched[addr] ?? null);
        notify(addr);
      }
    })
    .catch(() => {
      for (const addr of batch) setCached(addr, null);
    });
}

function requestAddress(address: string): void {
  if (cache.has(address) || queued.has(address)) return;
  queued.add(address);
  timer ??= setTimeout(flush, BATCH_DELAY_MS);
}

// The folders whose mail may have a picture of its sender fetched: all but junk. Mail from a
// folder the app does not know yet gets none, as it may be junk.
export function avatarFolderIds(folders: Folder[]): Set<number> {
  return new Set(folders.filter((entry) => entry.role !== 'junk').map((entry) => entry.id));
}

export function useSenderAvatar(address: string, enabled: boolean): string | undefined {
  const key = enabled ? address.trim().toLowerCase() : '';
  const [, setVersion] = useState(0);

  useEffect(() => {
    if (!key || !key.includes('@')) return;
    let set = listeners.get(key);
    if (!set) {
      set = new Set();
      listeners.set(key, set);
    }
    const update = () => setVersion((v) => v + 1);
    set.add(update);
    requestAddress(key);
    return () => {
      set.delete(update);
      if (set.size === 0) listeners.delete(key);
    };
  }, [key]);

  if (!key) return undefined;
  return cache.get(key) ?? undefined;
}
