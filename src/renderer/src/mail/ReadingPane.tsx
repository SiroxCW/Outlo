import { Button, Spinner } from '@fluentui/react-components';
import { MailMultipleRegular, MailRegular } from '@fluentui/react-icons';
import type { RefObject } from 'react';
import type { Account, ResponseKind } from '@shared/api';
import type { OpenMessage } from '../core/useMessage';
import { t } from '../i18n';
import { Compose, type SentMessage } from './Compose';
import { MessageCard } from './MessageCard';
import { useReadingStyles } from './readingStyles';

// What the reading pane shows while there is no message to show.
export function ReadingPlaceholder({ loading }: { loading: boolean }) {
  const styles = useReadingStyles();
  return (
    <div className={styles.empty}>
      {loading ? (
        <Spinner label={t('reading.loading')} />
      ) : (
        <>
          <MailRegular className={styles.emptyIcon} />
          {t('reading.empty')}
        </>
      )}
    </div>
  );
}

// What the reading pane shows while several rows of the list are picked.
export function PickedPlaceholder({ count, onClear }: { count: number; onClear(): void }) {
  const styles = useReadingStyles();
  return (
    <div className={styles.empty}>
      <MailMultipleRegular className={styles.emptyIcon} />
      {t('list.pickedCount').replace('{count}', String(count))}
      <Button appearance="subtle" onClick={onClear}>
        {t('list.clearPicked')}
      </Button>
    </div>
  );
}

// What the reading pane does with messages: answering them, and closing a sent or thrown away
// draft.
export interface ReadingActions {
  // The accounts a mail can be written from. A new mail offers them as its sender.
  senders: Account[];
  // In All inboxes, own addresses are shown next to their name.
  ownAddresses?: ReadonlySet<string>;
  onRespond(kind: ResponseKind, messageId: number): void;
  onClosed(sourceId: number | null, sent?: SentMessage): void;
  // A draft goes on as another one, in the account of the sender the user chose.
  onMoved(id: number): void;
  // The open message keeps here how it is printed as it is shown, for the ribbon and Ctrl+P.
  printRef?: RefObject<(() => void) | undefined>;
  // Mail is shown as plain text, as the user chose.
  plainText?: boolean;
}

interface ReadingPaneProps extends ReadingActions {
  // The message is undefined while loading, null when nothing is selected or it is gone.
  open: OpenMessage;
  dark: boolean;
}

// One message, when the list shows messages one by one. A draft written here opens in the editor.
export function ReadingPane({
  open,
  dark,
  senders,
  ownAddresses,
  onRespond,
  onClosed,
  onMoved,
  printRef,
  plainText,
}: ReadingPaneProps) {
  const styles = useReadingStyles();
  const { message } = open;
  if (!message) return <ReadingPlaceholder loading={message === undefined} />;
  return (
    <article className={styles.root}>
      <h1 className={styles.subject}>{message.subject || t('reading.noSubject')}</h1>
      {message.isDraft ? (
        <Compose
          id={message.id}
          size="fill"
          dark={dark}
          senders={senders}
          ownAddresses={ownAddresses}
          onClosed={onClosed}
          onMoved={onMoved}
        />
      ) : (
        <MessageCard
          key={message.id}
          open={open}
          message={message}
          dark={dark}
          size="fill"
          ownAddresses={ownAddresses}
          onRespond={(kind) => onRespond(kind, message.id)}
          printRef={printRef}
          plainText={plainText}
        />
      )}
    </article>
  );
}
