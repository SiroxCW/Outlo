import { makeStyles, mergeClasses, Tab, TabList, tokens } from '@fluentui/react-components';
import { ChevronDownRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type Ref,
} from 'react';
import type { Folder, ListEntry, MessageFilter, MessageSummary } from '@shared/api';
import { useCoreEvents } from '../core/events';
import type { ListView, MessageListSource, MessageListState } from '../core/messageList';
import { t } from '../i18n';
import { createListLayout, expandRow, type ListRow } from './listLayout';
import { ListMenus } from './ListMenus';
import {
  CHILD_ROW_HEIGHT,
  ChildRow,
  MESSAGE_ROW_HEIGHT,
  MessageRow,
  type QuickAction,
  type RowEvents,
} from './MessageRow';
import {
  canMoveRows,
  MAX_PICKED,
  MESSAGES_DRAG_TYPE,
  rowKey,
  toggled,
  type PickedRow,
  type Target,
} from './picking';

const HEADER_ROW_HEIGHT = 32;
const ROW_HEIGHTS: Record<ListRow['kind'], number> = {
  header: HEADER_ROW_HEIGHT,
  message: MESSAGE_ROW_HEIGHT,
  child: CHILD_ROW_HEIGHT,
};
const FALLBACK_NOW = new Date();

interface OpenConversation {
  threadId: number;
  // Where its row was last seen.
  offset: number;
  messages: MessageSummary[];
}

const useStyles = makeStyles({
  root: { height: '100%', display: 'flex', flexDirection: 'column', minWidth: 0 },
  header: {
    flexShrink: 0,
    height: '44px',
    display: 'flex',
    alignItems: 'center',
    padding: '0 12px 0 24px',
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  title: { fontSize: tokens.fontSizeBase400, fontWeight: tokens.fontWeightSemibold },
  scroll: { flexGrow: 1, overflowY: 'auto', outlineStyle: 'none', position: 'relative' },
  row: { position: 'absolute', top: 0, left: 0, width: '100%' },
  group: {
    height: `${HEADER_ROW_HEIGHT}px`,
    width: '100%',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '0 12px',
    border: 'none',
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorNeutralForeground1,
    fontFamily: 'inherit',
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    textAlign: 'left',
  },
  chevron: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '12px',
  },
  // Shown under the mouse while rows are dragged, and kept out of sight otherwise.
  dragLabel: {
    position: 'fixed',
    top: '-200px',
    left: 0,
    maxWidth: '280px',
    padding: '6px 12px',
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorBrandBackground,
    color: tokens.colorNeutralForegroundOnBrand,
    fontSize: tokens.fontSizeBase300,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    pointerEvents: 'none',
  },
  empty: {
    flexGrow: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: tokens.colorNeutralForeground3,
  },
});

// What the app can do with the list from elsewhere: open the next or previous row.
export interface ListCommands {
  step(by: 1 | -1): void;
}

interface MessageListProps {
  commands?: Ref<ListCommands>;
  folder: Folder | undefined;
  allInboxes: boolean;
  // All folders, to name the one a message of a conversation lies in.
  folders: Folder[];
  filter: MessageFilter;
  view: ListView;
  source: MessageListSource | undefined;
  state: MessageListState | undefined;
  selectedId: number | undefined;
  // The open message was picked below its conversation. Its own row is marked, not the
  // conversation's.
  selectedChild: boolean;
  showAvatars?: boolean;
  onFilter(filter: MessageFilter): void;
  onView(view: ListView): void;
  onSelect(message: MessageSummary, child: boolean): void;
  // Two or more rows picked with Ctrl or Shift. Then no message is open.
  picked: readonly PickedRow[] | undefined;
  // Picks rows. One opens, none closes what is open.
  onPick(rows: PickedRow[]): void;
  // The messages of the open conversation, so the app knows how a picked one is now.
  onChildren(messages: MessageSummary[]): void;
  // The right mouse button on a row, and what the menu is for.
  onMenu(target: Target, at: { x: number; y: number }): void;
  // Rows dragged, or undefined when the drag is over.
  onDrag(target: Target | undefined): void;
  onQuick(row: PickedRow, action: QuickAction): void;
  // The Delete key. Undefined where the open message cannot be deleted.
  onDelete: (() => void) | undefined;
}

export function MessageList(props: MessageListProps) {
  const styles = useStyles();
  const { folder, view, source, state, selectedId, picked, onChildren } = props;
  // The newest message of an open conversation has two rows: the conversation's and its own.
  // Only the one the user clicked is marked.
  const pickedChild = props.selectedChild;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // The row the keys move from, and where Shift picks from.
  const selectedOffset = useRef<number>(undefined);
  const anchorOffset = useRef<number>(undefined);
  // Picking a range waits for its rows. A click in the meantime wins.
  const pickRound = useRef(0);
  const dragLabel = useRef<HTMLDivElement>(null);
  // The conversation whose messages are shown below its row. One at a time.
  const [open, setOpen] = useState<OpenConversation>();
  const foldersById = useMemo(
    () => new Map(props.folders.map((entry) => [entry.id, entry])),
    [props.folders],
  );

  // New mail moves the rows, so the row of the open conversation is looked up again.
  const openOffset =
    open && source
      ? source.get(open.offset)?.threadId === open.threadId
        ? open.offset
        : source.offsetOfThread(open.threadId)
      : undefined;
  const openSize = open?.messages.length ?? 0;
  const layout = useMemo(() => {
    const plain = createListLayout(state?.groups ?? [], collapsed);
    return openOffset === undefined ? plain : expandRow(plain, openOffset, openSize);
  }, [state?.groups, collapsed, openOffset, openSize]);
  // The React Compiler is not in use, so its warning about this library does not apply.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: layout.rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => ROW_HEIGHTS[layout.rowAt(index).kind],
    overscan: 6,
  });
  // Rows can change their kind at the same position, so the sizes are worked out again.
  useEffect(() => virtualizer.measure(), [layout, virtualizer]);

  // A different folder starts at the top again.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    selectedOffset.current = undefined;
    anchorOffset.current = undefined;
    pickRound.current++;
    setOpen(undefined);
  }, [source]);
  useEffect(() => onChildren(open?.messages ?? []), [open, onChildren]);

  const loadConversation = useCallback(async (message: MessageSummary, offset: number) => {
    if (message.threadId === null) return;
    const messages = await window.outlo
      .request('conversations.get', { messageId: message.id, folderId: message.folderId })
      .catch(() => []);
    setOpen(messages.length > 1 ? { threadId: message.threadId, offset, messages } : undefined);
  }, []);
  const toggleConversation = (message: ListEntry, offset: number) => {
    if (open?.threadId === message.threadId) setOpen(undefined);
    else void loadConversation(message, offset);
  };
  // An open conversation follows changes, like an answer that arrives.
  useCoreEvents(
    (event) => event.type === 'messages.changed' && open !== undefined,
    () => {
      if (!open) return;
      const head = source?.get(openOffset ?? open.offset);
      void loadConversation(
        head?.threadId === open.threadId ? head : open.messages[0]!,
        openOffset ?? open.offset,
      );
    },
  );

  const toggleGroup = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const select = (message: MessageSummary, offset: number, child = false) => {
    selectedOffset.current = offset;
    anchorOffset.current = offset;
    pickRound.current++;
    props.onSelect(message, child);
  };

  // Where the open message is in the list. One opened from elsewhere has no offset here yet.
  const currentOffset = () => {
    let current = selectedOffset.current;
    if (
      selectedId !== undefined &&
      (current === undefined || source?.get(current)?.id !== selectedId)
    ) {
      current = source?.offsetOf(selectedId) ?? current;
    }
    return current;
  };

  // The open message as a row, so Ctrl can add another one to it.
  const openRow = (): PickedRow | undefined => {
    if (selectedId === undefined) return undefined;
    const top = pickedChild ? undefined : source?.peek(selectedId);
    if (top) return { entry: top.entry, child: false };
    const child = open?.messages.find((entry) => entry.id === selectedId);
    return child && { entry: child, child: true };
  };
  const pickedKeys = useMemo(() => new Set(picked?.map(rowKey)), [picked]);
  const isPicked = (row: PickedRow) => pickedKeys.has(rowKey(row));

  // Shift picks the rows from where it started to here, up to MAX_PICKED of them.
  const pickRange = async (from: number, to: number) => {
    if (!source) return;
    const round = ++pickRound.current;
    const start = to >= from ? from : Math.max(to, from - MAX_PICKED + 1);
    const end = to >= from ? Math.min(to, from + MAX_PICKED - 1) : from;
    const entries = await source.rows(start, end).catch(() => undefined);
    if (!entries || round !== pickRound.current) return;
    selectedOffset.current = to;
    props.onPick(entries.map((entry) => ({ entry, child: false })));
  };

  // A click opens the row. With Ctrl it is added to the picked rows or taken out, with Shift
  // the rows up to it are picked.
  const click = (entry: MessageSummary, offset: number, child: boolean, event: MouseEvent) => {
    if (event.shiftKey) {
      anchorOffset.current ??= currentOffset() ?? offset;
      void pickRange(anchorOffset.current, offset);
      return;
    }
    if (!event.ctrlKey && !event.metaKey) {
      select(entry, offset, child);
      return;
    }
    selectedOffset.current = offset;
    anchorOffset.current = offset;
    pickRound.current++;
    const here = openRow();
    props.onPick(toggled(picked ?? (here ? [here] : []), { entry, child }));
  };

  const eventsOf = (row: PickedRow, offset: number): RowEvents => ({
    // The menu is for the picked rows when the row is one of them. Another row opens first,
    // as in Outlook.
    onMenu: (event) => {
      const many = isPicked(row);
      if (!many && !(row.entry.id === selectedId && row.child === pickedChild)) {
        select(row.entry, offset, row.child);
      }
      props.onMenu(many ? 'selection' : [row], { x: event.clientX, y: event.clientY });
    },
    onDragStart: (event: DragEvent) => {
      const many = isPicked(row);
      const count = many ? (picked?.length ?? 1) : 1;
      event.dataTransfer.setData(MESSAGES_DRAG_TYPE, String(count));
      event.dataTransfer.effectAllowed = 'move';
      const label = dragLabel.current;
      if (label) {
        label.textContent =
          count === 1
            ? row.entry.subject || t('reading.noSubject')
            : t('list.dragCount').replace('{count}', String(count));
        event.dataTransfer.setDragImage(label, -12, -12);
      }
      props.onDrag(many ? 'selection' : [row]);
    },
    onDragEnd: () => props.onDrag(undefined),
    onQuick: (action) => props.onQuick(row, action),
    canDelete: canMoveRows([row], props.folders, 'deleted'),
  });

  const scrollTo = (offset: number) => {
    const row = layout.rowOfOffset(offset);
    if (row !== null) virtualizer.scrollToIndex(row);
  };

  // Opens the next or previous row and scrolls it into view. With Shift the rows up to it are
  // picked instead.
  const step = (by: 1 | -1, extend = false) => {
    if (!source || !state || state.total === 0) return;
    // A filtered list drops the message that was open before, so the open one may have moved.
    const current = currentOffset();
    const offset = Math.min(state.total - 1, Math.max(0, current === undefined ? 0 : current + by));
    if (extend) {
      anchorOffset.current ??= current ?? offset;
      selectedOffset.current = offset;
      void pickRange(anchorOffset.current, offset);
      scrollTo(offset);
      return;
    }
    const message = source.get(offset);
    if (!message) return;
    select(message, offset);
    scrollTo(offset);
  };
  useImperativeHandle(props.commands, () => ({ step }));

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Delete' && props.onDelete) {
      event.preventDefault();
      props.onDelete();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a' && state?.total) {
      event.preventDefault();
      anchorOffset.current = 0;
      void pickRange(0, state.total - 1);
      return;
    }
    const by = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (by === 0) return;
    event.preventDefault();
    step(by, event.shiftKey);
  };

  const isInbox = props.allInboxes || folder?.role === 'inbox';
  return (
    <section className={styles.root}>
      <div className={styles.header}>
        {isInbox ? (
          <TabList
            size="small"
            selectedValue={props.filter}
            onTabSelect={(_event, data) => props.onFilter(data.value as MessageFilter)}
          >
            <Tab value="focused">{t('list.focused')}</Tab>
            <Tab value="other">{t('list.other')}</Tab>
          </TabList>
        ) : (
          <span className={styles.title}>{folder?.name}</span>
        )}
        <ListMenus
          show={view.show}
          sort={view.sort}
          onShow={(show) => props.onView({ ...view, show })}
          onSort={(sort) => props.onView({ ...view, sort })}
        />
      </div>

      {state?.loaded && state.total === 0 ? (
        <div className={styles.empty}>
          {t(
            view.show !== 'all'
              ? 'list.emptyFiltered'
              : props.allInboxes
                ? 'list.emptyInboxes'
                : 'list.empty',
          )}
        </div>
      ) : (
        <div
          ref={scrollRef}
          className={styles.scroll}
          role="listbox"
          tabIndex={0}
          onKeyDown={onKeyDown}
        >
          <div style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = layout.rowAt(item.index);
              const style = { transform: `translateY(${item.start}px)` };
              if (row.kind === 'header') {
                return (
                  <button
                    key={`group-${row.group.key}`}
                    type="button"
                    className={mergeClasses(styles.row, styles.group)}
                    style={style}
                    onClick={() => toggleGroup(row.group.key)}
                  >
                    <span className={styles.chevron}>
                      {collapsed.has(row.group.key) ? (
                        <ChevronRightRegular />
                      ) : (
                        <ChevronDownRegular />
                      )}
                    </span>
                    {row.group.label}
                  </button>
                );
              }
              if (row.kind === 'child') {
                const child = open!.messages[row.index]!;
                const isHead = source?.get(row.offset)?.id === child.id;
                const childFolder = foldersById.get(child.folderId);
                const inList = props.allInboxes
                  ? childFolder?.role === 'inbox'
                  : child.folderId === folder?.id;
                const childRow = { entry: child, child: true };
                return (
                  <div key={`child-${child.id}`} className={styles.row} style={style}>
                    <ChildRow
                      message={child}
                      folderName={inList ? undefined : childFolder?.name}
                      selected={
                        picked
                          ? isPicked(childRow)
                          : child.id === selectedId && (pickedChild || !isHead)
                      }
                      showAvatar={props.showAvatars}
                      lookUpAvatar={folder?.role !== 'junk'}
                      now={state?.now ?? FALLBACK_NOW}
                      onSelect={(selected, event) => click(selected, row.offset, true, event)}
                      events={eventsOf(childRow, row.offset)}
                    />
                  </div>
                );
              }
              const message = source?.get(row.offset);
              const expanded = message?.threadId != null && message.threadId === open?.threadId;
              return (
                <div key={`message-${row.offset}`} className={styles.row} style={style}>
                  <MessageRow
                    message={message}
                    selected={
                      message !== undefined &&
                      (picked
                        ? isPicked({ entry: message, child: false })
                        : message.id === selectedId && !(expanded && pickedChild))
                    }
                    showRecipient={folder?.role === 'sent' || folder?.role === 'drafts'}
                    showAvatar={props.showAvatars}
                    lookUpAvatar={folder?.role !== 'junk'}
                    now={state?.now ?? FALLBACK_NOW}
                    onSelect={(selected, event) => click(selected, row.offset, false, event)}
                    events={message && eventsOf({ entry: message, child: false }, row.offset)}
                    expanded={expanded}
                    onToggle={(entry) => toggleConversation(entry, row.offset)}
                  />
                </div>
              );
            })}
          </div>
          <div ref={dragLabel} className={styles.dragLabel} aria-hidden />
        </div>
      )}
    </section>
  );
}
