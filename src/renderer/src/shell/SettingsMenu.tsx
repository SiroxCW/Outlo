import {
  Button,
  Menu,
  MenuDivider,
  MenuGroup,
  MenuGroupHeader,
  MenuItem,
  MenuItemCheckbox,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tooltip,
} from '@fluentui/react-components';
import {
  BeakerRegular,
  ChatMultipleRegular,
  DeleteRegular,
  DocumentTextRegular,
  PersonCircleRegular,
  SettingsRegular,
  SignatureRegular,
  Speaker2Regular,
  WindowRegular,
} from '@fluentui/react-icons';
import {
  NOTIFY_CHOICES,
  OFFLINE_CHOICES,
  UNDO_SEND_CHOICES,
  type NotifyChoice,
  type OfflineChoice,
  type TitleBarStyle,
} from '@shared/api';
import { t, type TextKey } from '../i18n';
import { THEME_CHOICES, THEME_LABELS, type ThemeChoice } from '../theme';

interface SettingsMenuProps {
  theme: ThemeChoice;
  onTheme(theme: ThemeChoice): void;
  titleBar: TitleBarStyle;
  onTitleBar(style: TitleBarStyle): void;
  demo: boolean;
  onDemo(demo: boolean): void;
  conversations: boolean;
  onConversations(on: boolean): void;
  avatars: boolean;
  onAvatars(on: boolean): void;
  // Seconds a sent message waits, so it can be taken back.
  undoSend: number;
  onUndoSend(seconds: number): void;
  // Which new mail the desktop announces, and whether with a sound.
  notify: NotifyChoice;
  onNotify(choice: NotifyChoice): void;
  notifySound: boolean;
  onNotifySound(on: boolean): void;
  // How much of the mail's text stays on this computer.
  offline: OfflineChoice;
  onOffline(choice: OfflineChoice): void;
  // New mail is written as plain text, and mail is read as plain text.
  composePlain: boolean;
  onComposePlain(on: boolean): void;
  readPlain: boolean;
  onReadPlain(on: boolean): void;
  // Undefined while no account has its mail in the app.
  onSignatures: (() => void) | undefined;
  onDeleteData(): void;
  // The menu opens over the place of a web account, which has to step aside meanwhile.
  onOpenChange(open: boolean): void;
}

const UNDO_LABELS: Record<(typeof UNDO_SEND_CHOICES)[number], TextKey> = {
  0: 'settings.undoOff',
  5: 'settings.undo5',
  10: 'settings.undo10',
};

const OFFLINE_LABELS: Record<OfflineChoice, TextKey> = {
  month: 'settings.offlineMonth',
  year: 'settings.offlineYear',
  all: 'settings.offlineAll',
};

const NOTIFY_LABELS: Record<NotifyChoice, TextKey> = {
  focused: 'settings.notifyFocused',
  all: 'settings.notifyAll',
  off: 'settings.notifyOff',
};

// The settings of the View tab, also reachable while an account in web mode hides the ribbon,
// how long a sent message can be taken back, the notifications of new mail, plain text, how
// much mail is kept offline, and signatures.
export function SettingsMenu(props: SettingsMenuProps) {
  const checked = {
    theme: [props.theme],
    undo: [String(props.undoSend)],
    notify: [props.notify],
    offline: [props.offline],
    format: [props.composePlain ? 'text' : 'html'],
    reading: props.readPlain ? ['plain'] : [],
    sound: props.notifySound ? ['on'] : [],
    window: props.titleBar === 'native' ? ['native'] : [],
    session: props.demo ? ['demo'] : [],
    list: props.conversations ? ['conversations'] : [],
    avatars: props.avatars ? ['on'] : [],
  };
  return (
    <Menu
      checkedValues={checked}
      onCheckedValueChange={(_event, { name, checkedItems }) => {
        const on = checkedItems.length > 0;
        if (name === 'theme') props.onTheme(checkedItems[0] as ThemeChoice);
        if (name === 'window') props.onTitleBar(on ? 'native' : 'custom');
        if (name === 'session') props.onDemo(on);
        if (name === 'list') props.onConversations(on);
        if (name === 'avatars') props.onAvatars(on);
        if (name === 'undo') props.onUndoSend(Number(checkedItems[0]));
        if (name === 'notify') props.onNotify(checkedItems[0] as NotifyChoice);
        if (name === 'sound') props.onNotifySound(on);
        if (name === 'offline') props.onOffline(checkedItems[0] as OfflineChoice);
        if (name === 'format') props.onComposePlain(checkedItems[0] === 'text');
        if (name === 'reading') props.onReadPlain(on);
      }}
      onOpenChange={(_event, data) => props.onOpenChange(data.open)}
      // In a low window the menu scrolls instead of running off the bottom.
      positioning={{
        position: 'below',
        align: 'end',
        autoSize: 'height',
        overflowBoundaryPadding: 8,
      }}
    >
      <MenuTrigger disableButtonEnhancement>
        {/* Beside the button, inside the title bar: below it the page of a web account may lie. */}
        <Tooltip content={t('settings.title')} relationship="label" positioning="before">
          <Button appearance="subtle" icon={<SettingsRegular />} />
        </Tooltip>
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuGroup>
            <MenuGroupHeader>{t('ribbon.theme')}</MenuGroupHeader>
            {THEME_CHOICES.map((choice) => (
              <MenuItemRadio key={choice} name="theme" value={choice}>
                {t(THEME_LABELS[choice])}
              </MenuItemRadio>
            ))}
          </MenuGroup>
          <MenuDivider />
          <MenuGroup>
            <MenuGroupHeader>{t('settings.undoSend')}</MenuGroupHeader>
            {UNDO_SEND_CHOICES.map((seconds) => (
              <MenuItemRadio key={seconds} name="undo" value={String(seconds)}>
                {t(UNDO_LABELS[seconds])}
              </MenuItemRadio>
            ))}
          </MenuGroup>
          <MenuDivider />
          <MenuGroup>
            <MenuGroupHeader>{t('settings.notify')}</MenuGroupHeader>
            {NOTIFY_CHOICES.map((choice) => (
              <MenuItemRadio key={choice} name="notify" value={choice}>
                {t(NOTIFY_LABELS[choice])}
              </MenuItemRadio>
            ))}
            <MenuItemCheckbox
              name="sound"
              value="on"
              icon={<Speaker2Regular />}
              disabled={props.notify === 'off'}
            >
              {t('settings.notifySound')}
            </MenuItemCheckbox>
          </MenuGroup>
          <MenuDivider />
          <MenuGroup>
            <MenuGroupHeader>{t('settings.format')}</MenuGroupHeader>
            <MenuItemRadio name="format" value="html">
              {t('settings.formatHtml')}
            </MenuItemRadio>
            <MenuItemRadio name="format" value="text">
              {t('settings.formatText')}
            </MenuItemRadio>
            <MenuItemCheckbox name="reading" value="plain">
              {t('settings.readPlain')}
            </MenuItemCheckbox>
          </MenuGroup>
          <MenuDivider />
          <MenuGroup>
            <MenuGroupHeader>{t('settings.offline')}</MenuGroupHeader>
            {OFFLINE_CHOICES.map((choice) => (
              <MenuItemRadio key={choice} name="offline" value={choice}>
                {t(OFFLINE_LABELS[choice])}
              </MenuItemRadio>
            ))}
          </MenuGroup>
          <MenuDivider />
          <MenuItemCheckbox name="list" value="conversations" icon={<ChatMultipleRegular />}>
            {t('ribbon.conversations')}
          </MenuItemCheckbox>
          <MenuItemCheckbox name="avatars" value="on" icon={<PersonCircleRegular />}>
            {t('settings.avatars')}
          </MenuItemCheckbox>
          <MenuItemCheckbox name="window" value="native" icon={<WindowRegular />}>
            {t('ribbon.systemTitleBar')}
          </MenuItemCheckbox>
          <MenuItemCheckbox name="session" value="demo" icon={<BeakerRegular />}>
            {t('ribbon.demo')}
          </MenuItemCheckbox>
          {props.onSignatures && (
            <>
              <MenuDivider />
              <MenuItem icon={<SignatureRegular />} onClick={props.onSignatures}>
                {t('settings.signatures')}
              </MenuItem>
            </>
          )}
          <MenuDivider />
          {/* For bug reports. The log holds no addresses, names or texts of mail. */}
          <MenuItem icon={<DocumentTextRegular />} onClick={() => window.outlo.logs.openFolder()}>
            {t('settings.openLogs')}
          </MenuItem>
          <MenuItem icon={<DeleteRegular />} onClick={props.onDeleteData}>
            {t('settings.deleteData')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
