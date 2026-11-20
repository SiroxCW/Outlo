import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  MAX_PAGE_SIZE,
  type ListEntry,
  type ListFilter,
  type ListTarget,
  type MessageFilter,
  type MessageSort,
} from '@shared/api';
import { createDateGroups } from '../mail/dateGroups';
import type { ListGroup } from '../mail/listLayout';
import { groupLabel } from '../mail/sorting';
import { t } from '../i18n';
import { useCoreEvents } from './events';

const PAGE_SIZE = 100;
const MAX_CACHED_PAGES = 40;

interface Page {
  version: number;
  messages: ListEntry[];
}

export interface MessageListState {
  groups: ListGroup[];
  total: number;
  loaded: boolean;
  // The moment the groups were counted. Rows format their time relative to it.
  now: Date;
}

// How the user narrowed and ordered the list, with the Filter and Sort menus.
export interface ListView {
  show: ListFilter;
  sort: MessageSort;
  // One row per conversation, when sorted by date.
  conversations: boolean;
}

// Holds the part of a folder that is on screen. The list can be any length, because only the
// pages around the visible rows are fetched and kept.
export class MessageListSource {
  private state: MessageListState = { groups: [], total: 0, loaded: false, now: new Date() };
  private version = 0;
  private keepId: number | undefined;
  private readonly pages = new Map<number, Page>();
  // The loaded rows by message ID, made when first asked for after the pages changed.
  private index: Map<number, { entry: ListEntry; offset: number }> | undefined;
  private readonly requested = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly target: ListTarget,
    readonly filter: MessageFilter,
    readonly view: ListView,
  ) {
    this.refresh();
  }

  private get query() {
    return {
      ...this.target,
      filter: this.filter,
      show: this.view.show,
      sort: this.view.sort,
      conversations: this.view.conversations,
      ...(this.keepId === undefined ? {} : { keepId: this.keepId }),
    };
  }

  // The open message stays in a filtered list until another one is opened.
  keep(id: number | undefined): void {
    if (id === this.keepId) return;
    this.keepId = id;
    if (this.view.show !== 'all') this.refresh();
  }

  // Where a message is in the list, if its page is loaded and up to date. With shown, also on a
  // page that is about to be loaded again, as the list on screen still shows it.
  offsetOf(id: number, shown = false): number | undefined {
    return this.find((message) => message.id === id, shown);
  }

  // Where the row of a conversation is, under the same condition.
  offsetOfThread(threadId: number, shown = false): number | undefined {
    return this.find((message) => message.threadId === threadId, shown);
  }

  private find(test: (message: ListEntry) => boolean, shown: boolean): number | undefined {
    for (const [pageIndex, page] of this.pages) {
      if (page.version !== this.version && !shown) continue;
      const index = page.messages.findIndex(test);
      if (index >= 0) return pageIndex * PAGE_SIZE + index;
    }
    return undefined;
  }

  // A loaded row and where it is, also from a page about to be loaded again. Nothing is fetched.
  peek(id: number): { entry: ListEntry; offset: number } | undefined {
    if (!this.index) {
      this.index = new Map();
      // Map keeps insertion order, so the page loaded last wins.
      for (const [pageIndex, page] of this.pages) {
        page.messages.forEach((entry, index) =>
          this.index!.set(entry.id, { entry, offset: pageIndex * PAGE_SIZE + index }),
        );
      }
    }
    return this.index.get(id);
  }

  // The rows from one position to another, both included, as the list shows them now. They
  // are fetched afresh, in parts, and do not take the place of the pages on screen.
  async rows(from: number, to: number): Promise<ListEntry[]> {
    const parts: Promise<ListEntry[]>[] = [];
    for (let offset = from; offset <= to; offset += MAX_PAGE_SIZE) {
      const limit = Math.min(MAX_PAGE_SIZE, to - offset + 1);
      parts.push(
        window.outlo
          .request('messages.list', { ...this.query, offset, limit })
          .then((page) => page.messages),
      );
    }
    return (await Promise.all(parts)).flat();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): MessageListState => this.state;

  private notify(): void {
    // A new object tells React that messages may have arrived, even when the counts are the same.
    this.state = { ...this.state };
    for (const listener of this.listeners) listener();
  }

  // Counts again and marks the pages as outdated. They stay visible until fresh ones arrive.
  refresh(): void {
    const version = ++this.version;
    const now = new Date();
    this.countGroups(now)
      .then((counted) => {
        if (version !== this.version) return;
        let offset = 0;
        const groups = counted.map((group) => {
          const entry: ListGroup = { ...group, offset };
          offset += group.count;
          return entry;
        });
        this.state = { groups, total: offset, loaded: true, now };
        this.notify();
      })
      .catch(() => undefined);
  }

  // A list sorted by date is grouped by day, any other by the value it is sorted by.
  private async countGroups(now: Date): Promise<Omit<ListGroup, 'offset'>[]> {
    const { field, descending } = this.view.sort;
    if (field !== 'date') {
      const groups = await window.outlo.request('messages.countByGroup', this.query);
      return groups.map((group) => ({
        key: `${field}:${group.value}`,
        label: groupLabel(field, group.value),
        count: group.count,
      }));
    }
    const dateGroups = createDateGroups(now);
    const counts = await window.outlo.request('messages.countByTime', {
      ...this.query,
      boundaries: dateGroups.map((group) => group.start),
    });
    const groups = dateGroups.map((group, index) => ({
      key: group.key,
      label: 'key' in group.label ? t(group.label.key) : group.label.text,
      count: counts[index] ?? 0,
    }));
    return descending ? groups : groups.reverse();
  }

  // Returns the message at a position if it is loaded, and fetches its page if not.
  get(offset: number): ListEntry | undefined {
    const pageIndex = Math.floor(offset / PAGE_SIZE);
    const page = this.pages.get(pageIndex);
    if (page?.version !== this.version) this.load(pageIndex);
    return page?.messages[offset - pageIndex * PAGE_SIZE];
  }

  private load(pageIndex: number): void {
    const version = this.version;
    const key = `${version}:${pageIndex}`;
    if (this.requested.has(key)) return;
    this.requested.add(key);

    window.outlo
      .request('messages.list', { ...this.query, offset: pageIndex * PAGE_SIZE, limit: PAGE_SIZE })
      .then((result) => {
        this.requested.delete(key);
        if (version !== this.version) return;
        this.pages.delete(pageIndex);
        this.pages.set(pageIndex, { version, messages: result.messages });
        this.index = undefined;
        // Map keeps insertion order, so the first key is the page that was loaded longest ago.
        while (this.pages.size > MAX_CACHED_PAGES) {
          this.pages.delete(this.pages.keys().next().value!);
        }
        this.notify();
      })
      .catch(() => this.requested.delete(key));
  }
}

export function useMessageList(
  target: number | 'inbox' | undefined,
  inboxIds: readonly number[],
  filter: MessageFilter,
  { show, sort: { field, descending }, conversations }: ListView,
  openId: number | undefined,
) {
  const source = useMemo(
    () =>
      target === undefined
        ? undefined
        : new MessageListSource(
            target === 'inbox' ? { role: 'inbox' } : { folderId: target },
            filter,
            {
              show,
              sort: { field, descending },
              conversations,
            },
          ),
    [target, filter, show, field, descending, conversations],
  );
  const state = useSyncExternalStore(
    source?.subscribe ?? (() => () => undefined),
    source?.getState ?? (() => undefined),
  );

  useEffect(() => source?.keep(openId), [source, openId]);

  // Adding or removing an account changes which inboxes belong to the combined list.
  const inboxKey = target === 'inbox' ? inboxIds.join(',') : '';
  const seenInboxes = useRef({ source, inboxKey });
  useEffect(() => {
    const sameSource = seenInboxes.current.source === source;
    const changed = seenInboxes.current.inboxKey !== inboxKey;
    seenInboxes.current = { source, inboxKey };
    if (sameSource && changed && target === 'inbox') source?.refresh();
  }, [inboxKey, target, source]);

  useCoreEvents(
    (event) =>
      event.type === 'messages.changed' &&
      source !== undefined &&
      (target === 'inbox'
        ? event.payload.folderIds.some((id) => inboxIds.includes(id))
        : event.payload.folderIds.includes(target!)),
    () => source?.refresh(),
  );

  // The date groups depend on the day. Count again when the window comes back after a while.
  useEffect(() => {
    const onFocus = () => source?.refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [source]);

  return { source, state };
}
