import { Avatar, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import {
  AttachRegular,
  ChevronDownRegular,
  ChevronRightRegular,
  DeleteRegular,
  FlagFilled,
  FlagRegular,
  ImportantFilled,
  MailReadRegular,
  MailUnreadRegular,
} from '@fluentui/react-icons';
import { memo, type DragEvent, type MouseEvent, type ReactElement } from 'react';
import type { ListEntry, MessageSummary } from '@shared/api';
import { t } from '../i18n';
import { CategoryTags } from './categories';
import { formatAddresses, formatListTime } from './format';
import { useSenderAvatar } from './senderAvatars';

// The buttons a row shows while the mouse is on it, as in Outlook. They act on that row only.
export type QuickAction = 'delete' | 'read' | 'unread' | 'flag' | 'unflag';

// What a row tells the list besides a click: the right mouse button, a drag and its buttons.
export interface RowEvents {
  onMenu(event: MouseEvent): void;
  onDragStart(event: DragEvent): void;
  onDragEnd(): void;
  onQuick(action: QuickAction): void;
  canDelete: boolean;
}

// Class names the hover of a row refers to.
const QUICK = 'outlo-quick';
const MARKS = 'outlo-marks';

export const MESSAGE_ROW_HEIGHT = 72;
export const CHILD_ROW_HEIGHT = 52;

const useStyles = makeStyles({
  root: {
    height: `${MESSAGE_ROW_HEIGHT}px`,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    gap: '10px',
    padding: '0 12px 0 36px',
    position: 'relative',
    borderBottom: `1px solid ${tokens.colorNeutralStroke3}`,
    cursor: 'default',
    userSelect: 'none',
    fontSize: tokens.fontSizeBase200,
    lineHeight: '20px',
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
    [`:hover .${QUICK}`]: { display: 'flex' },
    [`:hover .${MARKS}`]: { display: 'none' },
  },
  body: {
    flexGrow: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
  },
  avatar: { flexShrink: 0 },
  logoAvatar: {
    backgroundColor: '#ffffff',
    '& .fui-Avatar__image': { objectFit: 'contain' },
  },
  child: { height: `${CHILD_ROW_HEIGHT}px`, paddingLeft: '52px' },
  selected: {
    backgroundColor: tokens.colorBrandBackground2,
    boxShadow: `inset 0 0 0 1px ${tokens.colorBrandStroke2}`,
    ':hover': { backgroundColor: tokens.colorBrandBackground2 },
  },
  unreadBar: {
    position: 'absolute',
    left: 0,
    top: '2px',
    bottom: '2px',
    width: '3px',
    borderRadius: '2px',
    backgroundColor: tokens.colorBrandForeground1,
  },
  expand: {
    position: 'absolute',
    left: '8px',
    top: '6px',
    width: '24px',
    height: '24px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: 'transparent',
    color: tokens.colorNeutralForeground2,
    fontSize: '14px',
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Pressed },
  },
  line: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
  sender: { fontSize: tokens.fontSizeBase300, flexGrow: 1 },
  subject: { flexGrow: 1 },
  preview: { flexGrow: 1 },
  // Tags take at most half the line, so some of the text always shows.
  tags: { maxWidth: '50%' },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  unread: { fontWeight: tokens.fontWeightSemibold },
  unreadSubject: { color: tokens.colorBrandForeground1 },
  muted: { color: tokens.colorNeutralForeground3 },
  folder: { flexShrink: 0, color: tokens.colorBrandForeground1 },
  time: { flexShrink: 0 },
  icons: { display: 'flex', gap: '4px', flexShrink: 0, fontSize: '14px' },
  quick: { display: 'none', gap: '2px', flexShrink: 0, margin: '-2px 0' },
  quickButton: {
    width: '24px',
    height: '24px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: 'transparent',
    color: tokens.colorNeutralForeground2,
    fontSize: '16px',
    cursor: 'pointer',
    ':hover': {
      backgroundColor: tokens.colorNeutralBackground1Pressed,
      color: tokens.colorBrandForeground1,
    },
  },
  flag: { color: tokens.colorPaletteRedForeground1 },
  important: { color: tokens.colorPaletteRedForeground1 },
  draft: { color: tokens.colorPaletteRedForeground1 },
  placeholder: {
    height: '10px',
    borderRadius: '5px',
    backgroundColor: tokens.colorNeutralBackground5,
    margin: '5px 0',
  },
});

function QuickButton(props: { label: string; icon: ReactElement; onClick(): void }) {
  const styles = useStyles();
  return (
    <button
      type="button"
      className={styles.quickButton}
      title={props.label}
      aria-label={props.label}
      tabIndex={-1}
      // The row is not opened by its buttons.
      onClick={(event) => {
        event.stopPropagation();
        props.onClick();
      }}
    >
      {props.icon}
    </button>
  );
}

function QuickActions({
  events,
  unread,
  flagged,
}: {
  events: RowEvents;
  unread: boolean;
  flagged: boolean;
}) {
  const styles = useStyles();
  return (
    <span className={mergeClasses(QUICK, styles.quick)}>
      {events.canDelete && (
        <QuickButton
          label={t('ribbon.delete')}
          icon={<DeleteRegular />}
          onClick={() => events.onQuick('delete')}
        />
      )}
      <QuickButton
        label={t(unread ? 'menu.markRead' : 'menu.markUnread')}
        icon={unread ? <MailReadRegular /> : <MailUnreadRegular />}
        onClick={() => events.onQuick(unread ? 'read' : 'unread')}
      />
      <QuickButton
        label={t(flagged ? 'menu.unflag' : 'ribbon.flag')}
        icon={flagged ? <FlagFilled /> : <FlagRegular />}
        onClick={() => events.onQuick(flagged ? 'unflag' : 'flag')}
      />
    </span>
  );
}

// What makes a row a thing to right-click and drag.
function rowHandlers(events: RowEvents | undefined) {
  if (!events) return {};
  return {
    draggable: true,
    onContextMenu: (event: MouseEvent) => {
      event.preventDefault();
      events.onMenu(event);
    },
    onDragStart: events.onDragStart,
    onDragEnd: events.onDragEnd,
  };
}

interface MessageRowProps {
  message: ListEntry | undefined;
  selected: boolean;
  // Sent mail shows who it went to, everything else who it came from.
  showRecipient: boolean;
  showAvatar?: boolean;
  // False where no picture is fetched for a sender, as in the junk folder: the row shows initials.
  lookUpAvatar?: boolean;
  now: Date;
  onSelect(message: ListEntry, event: MouseEvent): void;
  events?: RowEvents;
  // Set for a conversation of more than one message.
  expanded?: boolean;
  onToggle?(message: ListEntry): void;
}

export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const styles = useStyles();
  const { message, selected } = props;
  const avatarAddress = message
    ? (props.showRecipient ? message.to[0]?.address : message.conversation?.senders[0]?.address) ||
      message.from.address
    : '';
  const avatarUrl = useSenderAvatar(
    avatarAddress,
    Boolean(message && props.showAvatar && props.lookUpAvatar !== false),
  );

  // The row is on screen before its page has arrived from the core.
  if (!message) {
    return (
      <div className={styles.root} aria-hidden>
        <div className={styles.body}>
          <div className={styles.placeholder} style={{ width: '40%' }} />
          <div className={styles.placeholder} style={{ width: '75%' }} />
        </div>
      </div>
    );
  }

  // A row of a conversation speaks for all its messages, except for subject, text and time.
  const { conversation } = message;
  const unread = conversation ? conversation.unreadCount > 0 : !message.isRead;
  const flagged = conversation?.isFlagged ?? message.isFlagged;
  const files = conversation?.hasAttachments ?? message.hasAttachments;
  const draft = conversation?.hasDraft ?? message.isDraft;
  const categories = conversation?.categories ?? message.categories;
  const person = props.showRecipient
    ? formatAddresses(message.to)
    : conversation
      ? conversation.senders.map((sender) => sender.name || sender.address).join('; ')
      : message.from.name;
  const avatarPerson = props.showRecipient
    ? message.to[0]?.name || message.to[0]?.address
    : conversation?.senders[0]?.name || conversation?.senders[0]?.address;
  const avatarName = avatarPerson || message.from.name || message.from.address;
  const expandable = conversation !== undefined && conversation.size > 1 && props.onToggle;
  return (
    <div
      className={mergeClasses(styles.root, selected && styles.selected)}
      role="option"
      aria-selected={selected}
      aria-expanded={expandable ? props.expanded === true : undefined}
      onClick={(event) => props.onSelect(message, event)}
      {...rowHandlers(props.events)}
    >
      {unread && <div className={styles.unreadBar} />}
      {expandable && (
        <button
          type="button"
          className={styles.expand}
          aria-label={t(props.expanded ? 'list.collapse' : 'list.expand')}
          onClick={(event) => {
            event.stopPropagation();
            props.onToggle?.(message);
          }}
        >
          {props.expanded ? <ChevronDownRegular /> : <ChevronRightRegular />}
        </button>
      )}
      {props.showAvatar && (
        <Avatar
          name={avatarName}
          image={avatarUrl ? { src: avatarUrl } : undefined}
          color="colorful"
          size={40}
          className={mergeClasses(styles.avatar, avatarUrl && styles.logoAvatar)}
          aria-hidden
        />
      )}
      <div className={styles.body}>
        <div className={styles.line}>
          <span className={mergeClasses(styles.sender, styles.ellipsis, unread && styles.unread)}>
            {draft && <span className={styles.draft}>{t('list.draft')} </span>}
            {person || message.from.address}
          </span>
          <span className={mergeClasses(MARKS, styles.icons)}>
            {message.importance === 'high' && <ImportantFilled className={styles.important} />}
            {files && <AttachRegular />}
            {flagged && <FlagFilled className={styles.flag} />}
          </span>
          {props.events && <QuickActions events={props.events} unread={unread} flagged={flagged} />}
        </div>
        <div className={styles.line}>
          <span
            className={mergeClasses(
              styles.subject,
              styles.ellipsis,
              unread && styles.unread,
              unread && styles.unreadSubject,
            )}
          >
            {message.subject || t('reading.noSubject')}
          </span>
          <span className={mergeClasses(styles.time, unread && styles.unread)}>
            {formatListTime(message.receivedAt, props.now)}
          </span>
        </div>
        <div className={styles.line}>
          <span className={mergeClasses(styles.preview, styles.ellipsis, styles.muted)}>
            {message.preview}
          </span>
          <CategoryTags accountId={message.accountId} names={categories} className={styles.tags} />
        </div>
      </div>
    </div>
  );
});

interface ChildRowProps {
  message: MessageSummary;
  // Set when the message lies in another folder than the list, like an answer in Sent Items.
  folderName: string | undefined;
  selected: boolean;
  showAvatar?: boolean;
  lookUpAvatar?: boolean;
  now: Date;
  onSelect(message: MessageSummary, event: MouseEvent): void;
  events?: RowEvents;
}

// One message of an open conversation, below the row of the conversation.
export const ChildRow = memo(function ChildRow(props: ChildRowProps) {
  const styles = useStyles();
  const { message, selected } = props;
  const unread = !message.isRead;
  const senderLabel = message.from.name || message.from.address;
  const avatarUrl = useSenderAvatar(
    message.from.address,
    props.showAvatar === true && props.lookUpAvatar !== false,
  );
  return (
    <div
      className={mergeClasses(styles.root, styles.child, selected && styles.selected)}
      role="option"
      aria-selected={selected}
      onClick={(event) => props.onSelect(message, event)}
      {...rowHandlers(props.events)}
    >
      {unread && <div className={styles.unreadBar} />}
      {props.showAvatar && (
        <Avatar
          name={senderLabel}
          image={avatarUrl ? { src: avatarUrl } : undefined}
          color="colorful"
          size={32}
          className={mergeClasses(styles.avatar, avatarUrl && styles.logoAvatar)}
          aria-hidden
        />
      )}
      <div className={styles.body}>
        <div className={styles.line}>
          <span className={mergeClasses(styles.sender, styles.ellipsis, unread && styles.unread)}>
            {senderLabel}
          </span>
          <span className={mergeClasses(MARKS, styles.icons)}>
            {message.hasAttachments && <AttachRegular />}
            {message.isFlagged && <FlagFilled className={styles.flag} />}
          </span>
          {props.events && (
            <QuickActions events={props.events} unread={unread} flagged={message.isFlagged} />
          )}
          <span className={mergeClasses(styles.time, unread && styles.unread)}>
            {formatListTime(message.receivedAt, props.now)}
          </span>
        </div>
        <div className={styles.line}>
          {props.folderName && <span className={styles.folder}>{props.folderName}</span>}
          <span className={mergeClasses(styles.preview, styles.ellipsis, styles.muted)}>
            {message.preview}
          </span>
          <CategoryTags
            accountId={message.accountId}
            names={message.categories}
            className={styles.tags}
          />
        </div>
      </div>
    </div>
  );
});
