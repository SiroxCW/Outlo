import {
  Button,
  makeStyles,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  mergeClasses,
  shorthands,
  Spinner,
  tokens,
  Tooltip,
} from '@fluentui/react-components';
import {
  AttachRegular,
  DeleteRegular,
  DismissRegular,
  ErrorCircleRegular,
  OpenRegular,
  SaveRegular,
} from '@fluentui/react-icons';
import type { DraftAttachment } from '@shared/api';
import { t } from '../i18n';
import { formatSize } from './format';

const useStyles = makeStyles({
  list: { flexShrink: 0, display: 'flex', flexWrap: 'wrap', gap: '8px', padding: '8px 24px 0' },
  card: {
    display: 'flex',
    alignItems: 'center',
    maxWidth: '300px',
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
  },
  refused: shorthands.borderColor(tokens.colorPaletteRedBorder2),
  file: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    minWidth: 0,
    padding: '6px 4px 6px 10px',
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: tokens.fontSizeBase200,
  },
  clickable: {
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
  },
  waiting: { paddingRight: '10px', color: tokens.colorNeutralForeground3 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  muted: { flexShrink: 0, color: tokens.colorNeutralForeground3 },
  error: { flexShrink: 0, color: tokens.colorPaletteRedForeground1 },
});

interface DraftAttachmentsProps {
  attachments: DraftAttachment[];
  // Files being read and handed to the core, shown until they are part of the draft.
  adding: { key: number; name: string; size: number }[];
  onOpen(attachment: DraftAttachment, action: 'open' | 'save'): void;
  onRemove(attachment: DraftAttachment): void;
}

// The files of a draft, below its subject as in Outlook.
export function DraftAttachments({ attachments, adding, onOpen, onRemove }: DraftAttachmentsProps) {
  const styles = useStyles();
  if (attachments.length === 0 && adding.length === 0) return null;
  return (
    <div className={styles.list} role="list" aria-label={t('compose.attachments')}>
      {attachments.map((attachment) => {
        const refused = attachment.state === 'refused';
        return (
          <div
            key={attachment.id}
            role="listitem"
            className={mergeClasses(styles.card, refused && styles.refused)}
            title={refused ? (attachment.error ?? undefined) : undefined}
          >
            <Menu>
              <MenuTrigger disableButtonEnhancement>
                <button type="button" className={mergeClasses(styles.file, styles.clickable)}>
                  {refused ? <ErrorCircleRegular className={styles.error} /> : <AttachRegular />}
                  <span className={styles.name}>{attachment.name}</span>
                  <span className={styles.muted}>{formatSize(attachment.size)}</span>
                  {attachment.state === 'uploading' && (
                    <Spinner size="extra-tiny" title={t('compose.uploading')} />
                  )}
                </button>
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  <MenuItem icon={<OpenRegular />} onClick={() => onOpen(attachment, 'open')}>
                    {t('attachment.open')}
                  </MenuItem>
                  <MenuItem icon={<SaveRegular />} onClick={() => onOpen(attachment, 'save')}>
                    {t('attachment.save')}
                  </MenuItem>
                  <MenuItem icon={<DeleteRegular />} onClick={() => onRemove(attachment)}>
                    {t('compose.removeAttachment')}
                  </MenuItem>
                </MenuList>
              </MenuPopover>
            </Menu>
            <Tooltip content={t('compose.removeAttachment')} relationship="label">
              <Button
                size="small"
                appearance="transparent"
                icon={<DismissRegular />}
                onClick={() => onRemove(attachment)}
              />
            </Tooltip>
          </div>
        );
      })}
      {adding.map((file) => (
        <div key={`adding-${file.key}`} role="listitem" className={styles.card}>
          <span className={mergeClasses(styles.file, styles.waiting)}>
            <Spinner size="extra-tiny" />
            <span className={styles.name}>{file.name}</span>
            <span className={styles.muted}>{formatSize(file.size)}</span>
          </span>
        </div>
      ))}
    </div>
  );
}
