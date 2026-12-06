import {
  Button,
  Divider,
  makeStyles,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tab,
  TabList,
  ToggleButton,
  tokens,
  Tooltip,
} from '@fluentui/react-components';
import {
  ArchiveRegular,
  ArrowForwardRegular,
  ArrowReplyAllRegular,
  ArrowReplyRegular,
  ArrowUndoRegular,
  AttachRegular,
  ChatMultipleRegular,
  ClockRegular,
  ComposeRegular,
  DeleteRegular,
  FlagFilled,
  FlagRegular,
  FolderArrowRightRegular,
  ImageRegular,
  LinkRegular,
  MailReadRegular,
  MailUnreadRegular,
  NavigationRegular,
  PersonCircleRegular,
  PinRegular,
  PrintRegular,
  ShieldCheckmarkRegular,
  ShieldErrorRegular,
  SignatureRegular,
  TagRegular,
  TextFontRegular,
  TextTRegular,
  BeakerRegular,
  WindowRegular,
} from '@fluentui/react-icons';
import { useMemo, useState, type ReactElement, type ReactNode } from 'react';
import type { Folder, TitleBarStyle } from '@shared/api';
import { useSignatures } from '../core/useSignatures';
import { t } from '../i18n';
import { withKeys, type Command } from './shortcuts';
import type { ComposeActions } from '../mail/composeActions';
import { CategoryMenuList } from '../mail/categories';
import type { MailActions } from '../mail/mailActions';
import { moveTargets } from '../mail/picking';
import { THEME_CHOICES, THEME_LABELS, type ThemeChoice } from '../theme';

const useStyles = makeStyles({
  tabs: {
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
    height: '36px',
    paddingLeft: '8px',
  },
  ribbon: {
    display: 'flex',
    alignItems: 'stretch',
    height: '92px',
    margin: '0 8px',
    padding: '6px 4px 2px',
    boxSizing: 'border-box',
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow2,
    overflow: 'hidden',
  },
  group: { display: 'flex', flexDirection: 'column', padding: '0 4px' },
  // Groups line up from the left. A divider of Fluent takes all free room otherwise.
  divider: { flexGrow: 0 },
  groupButtons: { flexGrow: 1, display: 'flex', alignItems: 'flex-start', gap: '2px' },
  groupLabel: {
    textAlign: 'center',
    fontSize: tokens.fontSizeBase100,
    lineHeight: '16px',
    color: tokens.colorNeutralForeground3,
  },
  column: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start' },
  large: {
    flexDirection: 'column',
    gap: '2px',
    minWidth: '52px',
    height: '64px',
    padding: '4px 6px',
    fontWeight: tokens.fontWeightRegular,
    fontSize: tokens.fontSizeBase200,
    lineHeight: '14px',
    whiteSpace: 'pre-line',
    '& .fui-Button__icon': { fontSize: '28px', width: '28px', height: '28px', marginRight: 0 },
  },
  small: {
    minWidth: 0,
    height: '21px',
    padding: '0 6px',
    fontWeight: tokens.fontWeightRegular,
    fontSize: tokens.fontSizeBase200,
    justifyContent: 'flex-start',
    '& .fui-Button__icon': { fontSize: '16px', width: '16px', height: '16px' },
  },
  folderMenu: { maxHeight: '60vh', overflowX: 'hidden', overflowY: 'auto' },
});

interface RibbonProps {
  // For the open message or the picked rows.
  actions: MailActions;
  theme: ThemeChoice;
  titleBar: TitleBarStyle;
  onToggleFolders(): void;
  // Undefined where no account can write mail.
  onNewMail: (() => void) | undefined;
  onTheme(theme: ThemeChoice): void;
  onTitleBar(style: TitleBarStyle): void;
  demo: boolean;
  onDemo(demo: boolean): void;
  conversations: boolean;
  onConversations(on: boolean): void;
  avatars: boolean;
  onAvatars(on: boolean): void;
  // Set while a draft is open. The Insert tab is there only then, as in Outlook.
  compose: ComposeActions | undefined;
  // Opens the signature settings, starting with the account.
  onSignatures(accountId: number): void;
  // The Move menu, which its key opens too.
  moveOpen: boolean;
  onMoveOpenChange(open: boolean): void;
  // Prints the open message. Undefined while none is open, or rows are picked.
  onPrint: (() => void) | undefined;
}

type RibbonTab = 'home' | 'view' | 'insert' | 'options';

function Group({ label, children }: { label: string; children: ReactNode }) {
  const styles = useStyles();
  return (
    <>
      <div className={styles.group}>
        <div className={styles.groupButtons}>{children}</div>
        <div className={styles.groupLabel}>{label}</div>
      </div>
      <Divider vertical className={styles.divider} />
    </>
  );
}

interface ActionProps {
  label: string;
  icon: ReactElement;
  // Features of later phases are shown, but cannot be used yet.
  onClick?: () => void;
  // The keys that do the same.
  keys?: Command[];
}

// A button of the ribbon, with its keys in the tooltip as in Outlook.
function WithKeys({
  label,
  keys,
  children,
}: {
  label: string;
  keys?: Command[];
  children: ReactElement;
}) {
  if (!keys) return children;
  return (
    // Labels broken over two lines in the ribbon are one line in the tooltip.
    <Tooltip content={withKeys(label.replace(/\s+/g, ' '), ...keys)} relationship="description">
      {children}
    </Tooltip>
  );
}

function MoveMenu({
  folders,
  accepts,
  onMove,
  open,
  onOpenChange,
}: {
  folders: Folder[];
  accepts(folder: Folder): boolean;
  onMove(folderId: number): void;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const styles = useStyles();
  const targets = useMemo(() => moveTargets(folders, accepts), [folders, accepts]);
  return (
    <Menu
      open={open && targets.length > 0}
      onOpenChange={(_event, data) => onOpenChange(data.open)}
    >
      <MenuTrigger disableButtonEnhancement>
        <WithKeys label={t('ribbon.move')} keys={['move']}>
          <Button
            className={styles.large}
            appearance="subtle"
            icon={<FolderArrowRightRegular />}
            disabled={targets.length === 0}
          >
            {t('ribbon.move')}
          </Button>
        </WithKeys>
      </MenuTrigger>
      <MenuPopover>
        <MenuList className={styles.folderMenu}>
          {targets.map(({ folder, depth }) => (
            <MenuItem
              key={folder.id}
              style={{ paddingLeft: `${8 + depth * 16}px` }}
              onClick={() => onMove(folder.id)}
            >
              {folder.name}
            </MenuItem>
          ))}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

// The signatures of the draft's account, put in where the cursor is, as in Outlook.
function SignatureMenu({
  compose,
  onSignatures,
}: {
  compose: ComposeActions;
  onSignatures(accountId: number): void;
}) {
  const styles = useStyles();
  const { signatures } = useSignatures();
  const own = signatures?.filter((signature) => signature.accountId === compose.accountId) ?? [];
  return (
    <Menu>
      <MenuTrigger disableButtonEnhancement>
        <Button className={styles.large} appearance="subtle" icon={<SignatureRegular />}>
          {t('ribbon.signature')}
        </Button>
      </MenuTrigger>
      <MenuPopover>
        <MenuList className={styles.folderMenu}>
          {own.length === 0 && <MenuItem disabled>{t('ribbon.noSignatures')}</MenuItem>}
          {own.map((signature) => (
            <MenuItem key={signature.id} onClick={() => compose.insertSignature(signature.html)}>
              {signature.name}
            </MenuItem>
          ))}
          <MenuDivider />
          <MenuItem onClick={() => onSignatures(compose.accountId)}>
            {t('ribbon.signatures')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

function Large({ label, icon, onClick, keys }: ActionProps) {
  const styles = useStyles();
  return (
    <WithKeys label={label} keys={keys}>
      <Button
        className={styles.large}
        appearance="subtle"
        icon={icon}
        disabled={!onClick}
        onClick={onClick}
      >
        {label}
      </Button>
    </WithKeys>
  );
}

function Small({ label, icon, onClick, keys }: ActionProps) {
  const styles = useStyles();
  return (
    <WithKeys label={label} keys={keys}>
      <Button
        className={styles.small}
        appearance="subtle"
        icon={icon}
        disabled={!onClick}
        onClick={onClick}
      >
        {label}
      </Button>
    </WithKeys>
  );
}

export function Ribbon(props: RibbonProps) {
  const styles = useStyles();
  const [chosen, setTab] = useState<RibbonTab>('home');
  // The Move menu opened by its key shows on the Home tab.
  const drafting = chosen === 'insert' || chosen === 'options';
  const tab = props.moveOpen || (drafting && !props.compose) ? 'home' : chosen;
  const { actions, compose } = props;
  const { marks } = actions;
  const respond = actions.respond;

  return (
    <div>
      <div className={styles.tabs}>
        <Tooltip content={t('ribbon.toggleFolders')} relationship="label">
          <Button
            appearance="subtle"
            icon={<NavigationRegular />}
            onClick={props.onToggleFolders}
          />
        </Tooltip>
        <TabList
          size="small"
          selectedValue={tab}
          onTabSelect={(_event, data) => setTab(data.value as RibbonTab)}
        >
          <Tab value="home">{t('tab.home')}</Tab>
          <Tab value="view">{t('tab.view')}</Tab>
          {compose && <Tab value="insert">{t('tab.insert')}</Tab>}
          {compose && <Tab value="options">{t('tab.options')}</Tab>}
        </TabList>
      </div>

      {tab === 'home' && (
        <div className={styles.ribbon}>
          <Group label={t('ribbon.new')}>
            <Large
              label={t('ribbon.newMail')}
              icon={<ComposeRegular />}
              onClick={props.onNewMail}
              keys={['newMail']}
            />
          </Group>
          <Group label={t('ribbon.delete')}>
            <Large
              label={t('ribbon.delete')}
              icon={<DeleteRegular />}
              onClick={actions.delete}
              keys={['delete']}
            />
            <Large
              label={t('ribbon.archive')}
              icon={<ArchiveRegular />}
              onClick={actions.archive}
              keys={['archive']}
            />
            {actions.junk && actions.junk.notJunk ? (
              <Large
                label={t('ribbon.notJunk')}
                icon={<ShieldCheckmarkRegular />}
                onClick={actions.junk.onClick}
              />
            ) : (
              <Large
                label={t('ribbon.junk')}
                icon={<ShieldErrorRegular />}
                onClick={actions.junk ? actions.junk.onClick : undefined}
              />
            )}
          </Group>
          <Group label={t('ribbon.respond')}>
            <div className={styles.column}>
              <Small
                label={t('ribbon.reply')}
                icon={<ArrowReplyRegular />}
                onClick={respond && (() => respond('reply'))}
                keys={['reply']}
              />
              <Small
                label={t('ribbon.replyAll')}
                icon={<ArrowReplyAllRegular />}
                onClick={respond && (() => respond('replyAll'))}
                keys={['replyAll']}
              />
              <Small
                label={t('ribbon.forward')}
                icon={<ArrowForwardRegular />}
                onClick={respond && (() => respond('forward'))}
                keys={['forward']}
              />
            </div>
          </Group>
          <Group label={t('ribbon.move')}>
            <MoveMenu
              folders={actions.folders}
              accepts={actions.accepts}
              onMove={actions.move}
              open={props.moveOpen}
              onOpenChange={props.onMoveOpenChange}
            />
          </Group>
          <Group label={t('ribbon.tags')}>
            <Large
              label={t('ribbon.readUnread').replace(' / ', ' /\n')}
              icon={marks?.isRead ? <MailUnreadRegular /> : <MailReadRegular />}
              onClick={marks && (() => actions.setRead(!marks.isRead))}
              keys={['read', 'unread']}
            />
            <div className={styles.column}>
              <Menu>
                <MenuTrigger disableButtonEnhancement>
                  <Button
                    className={styles.small}
                    appearance="subtle"
                    icon={<TagRegular />}
                    disabled={!actions.categories}
                  >
                    {t('ribbon.categorize')}
                  </Button>
                </MenuTrigger>
                <MenuPopover>
                  <CategoryMenuList actions={actions} />
                </MenuPopover>
              </Menu>
              <Small
                label={t('ribbon.flag')}
                icon={marks?.isFlagged ? <FlagFilled /> : <FlagRegular />}
                onClick={marks && (() => actions.setFlagged(!marks.isFlagged))}
                keys={['flag']}
              />
              <Small label={t('ribbon.pin')} icon={<PinRegular />} />
            </div>
            <Large label={t('ribbon.snooze')} icon={<ClockRegular />} />
          </Group>
          <Group label={t('ribbon.print')}>
            <Large
              label={t('ribbon.print')}
              icon={<PrintRegular />}
              onClick={props.onPrint}
              keys={['print']}
            />
          </Group>
          <Group label={t('ribbon.undo')}>
            <Large label={t('ribbon.undo')} icon={<ArrowUndoRegular />} />
          </Group>
        </div>
      )}

      {tab === 'insert' && compose && (
        <div className={styles.ribbon}>
          <Group label={t('ribbon.include')}>
            <Large
              label={t('ribbon.attachFile')}
              icon={<AttachRegular />}
              onClick={compose.attachFiles}
            />
            <SignatureMenu compose={compose} onSignatures={props.onSignatures} />
          </Group>
          <Group label={t('ribbon.links')}>
            <Large
              label={t('ribbon.link')}
              icon={<LinkRegular />}
              onClick={compose.plainText ? undefined : compose.insertLink}
              keys={['link']}
            />
          </Group>
          <Group label={t('ribbon.illustrations')}>
            <Large
              label={t('ribbon.pictures')}
              icon={<ImageRegular />}
              onClick={compose.plainText ? undefined : compose.insertPictures}
            />
          </Group>
        </div>
      )}

      {tab === 'options' && compose && (
        <div className={styles.ribbon}>
          <Group label={t('ribbon.format')}>
            <Large
              label={compose.plainText ? t('ribbon.toHtml') : t('ribbon.toPlain')}
              icon={compose.plainText ? <TextFontRegular /> : <TextTRegular />}
              onClick={compose.switchFormat}
            />
          </Group>
        </div>
      )}

      {tab === 'view' && (
        <div className={styles.ribbon}>
          <Group label={t('ribbon.layout')}>
            <div className={styles.column}>
              <ToggleButton
                size="small"
                appearance="subtle"
                icon={<ChatMultipleRegular />}
                checked={props.conversations}
                onClick={() => props.onConversations(!props.conversations)}
              >
                {t('ribbon.conversations')}
              </ToggleButton>
              <ToggleButton
                size="small"
                appearance="subtle"
                icon={<PersonCircleRegular />}
                checked={props.avatars}
                onClick={() => props.onAvatars(!props.avatars)}
              >
                {t('settings.avatars')}
              </ToggleButton>
            </div>
          </Group>
          <Group label={t('ribbon.theme')}>
            {THEME_CHOICES.map((choice) => (
              <ToggleButton
                key={choice}
                size="small"
                appearance="subtle"
                checked={props.theme === choice}
                onClick={() => props.onTheme(choice)}
              >
                {t(THEME_LABELS[choice])}
              </ToggleButton>
            ))}
          </Group>
          <Group label={t('ribbon.window')}>
            <ToggleButton
              size="small"
              appearance="subtle"
              icon={<WindowRegular />}
              checked={props.titleBar === 'native'}
              onClick={() => props.onTitleBar(props.titleBar === 'native' ? 'custom' : 'native')}
            >
              {t('ribbon.systemTitleBar')}
            </ToggleButton>
          </Group>
          <Group label={t('ribbon.session')}>
            <ToggleButton
              size="small"
              appearance="subtle"
              icon={<BeakerRegular />}
              checked={props.demo}
              onClick={() => props.onDemo(!props.demo)}
            >
              {t('ribbon.demo')}
            </ToggleButton>
          </Group>
        </div>
      )}
    </div>
  );
}
