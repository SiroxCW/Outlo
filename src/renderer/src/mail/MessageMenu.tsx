import {
  makeStyles,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '@fluentui/react-components';
import {
  ArchiveRegular,
  ArrowForwardRegular,
  ArrowReplyAllRegular,
  ArrowReplyRegular,
  DeleteRegular,
  FlagFilled,
  FlagRegular,
  FolderArrowRightRegular,
  MailReadRegular,
  MailUnreadRegular,
  ShieldCheckmarkRegular,
  ShieldErrorRegular,
  TagRegular,
} from '@fluentui/react-icons';
import { useMemo } from 'react';
import { t } from '../i18n';
import { keysOf } from '../shell/shortcuts';
import { CategoryMenuList } from './categories';
import type { MailActions } from './mailActions';
import { moveTargets } from './picking';

const useStyles = makeStyles({
  folderMenu: { maxHeight: '60vh', overflowX: 'hidden', overflowY: 'auto' },
});

interface MessageMenuProps {
  // Where the right mouse button was pressed. Undefined while the menu is closed.
  at: { x: number; y: number } | undefined;
  actions: MailActions | undefined;
  onClose(): void;
}

// The menu of a row in the message list, for that row or the picked rows.
export function MessageMenu({ at, actions, onClose }: MessageMenuProps) {
  const styles = useStyles();
  // The menu opens at the mouse, as if at a point of zero size.
  const target = useMemo(
    () =>
      at && {
        getBoundingClientRect: () => ({
          x: at.x,
          y: at.y,
          left: at.x,
          top: at.y,
          right: at.x,
          bottom: at.y,
          width: 0,
          height: 0,
        }),
      },
    [at],
  );
  const folders = useMemo(
    () => (actions ? moveTargets(actions.folders, actions.accepts) : []),
    [actions],
  );
  if (!at || !actions) return null;
  const { marks, respond, junk } = actions;

  return (
    <Menu
      open
      onOpenChange={(_event, data) => {
        if (!data.open) onClose();
      }}
      positioning={{ target, position: 'below', align: 'start' }}
    >
      <MenuPopover>
        <MenuList>
          <MenuItem
            icon={<ArrowReplyRegular />}
            disabled={!respond}
            secondaryContent={keysOf('reply')}
            onClick={() => respond?.('reply')}
          >
            {t('ribbon.reply')}
          </MenuItem>
          <MenuItem
            icon={<ArrowReplyAllRegular />}
            disabled={!respond}
            secondaryContent={keysOf('replyAll')}
            onClick={() => respond?.('replyAll')}
          >
            {t('ribbon.replyAll')}
          </MenuItem>
          <MenuItem
            icon={<ArrowForwardRegular />}
            disabled={!respond}
            secondaryContent={keysOf('forward')}
            onClick={() => respond?.('forward')}
          >
            {t('ribbon.forward')}
          </MenuItem>
          <MenuDivider />
          <MenuItem
            icon={<DeleteRegular />}
            disabled={!actions.delete}
            secondaryContent={keysOf('delete')}
            onClick={() => actions.delete?.()}
          >
            {t('ribbon.delete')}
          </MenuItem>
          <MenuItem
            icon={<ArchiveRegular />}
            disabled={!actions.archive}
            secondaryContent={keysOf('archive')}
            onClick={() => actions.archive?.()}
          >
            {t('ribbon.archive')}
          </MenuItem>
          <Menu>
            <MenuTrigger disableButtonEnhancement>
              <MenuItem icon={<FolderArrowRightRegular />} disabled={folders.length === 0}>
                {t('menu.moveTo')}
              </MenuItem>
            </MenuTrigger>
            <MenuPopover>
              <MenuList className={styles.folderMenu}>
                {folders.map(({ folder, depth }) => (
                  <MenuItem
                    key={folder.id}
                    style={{ paddingLeft: `${8 + depth * 16}px` }}
                    onClick={() => actions.move(folder.id)}
                  >
                    {folder.name}
                  </MenuItem>
                ))}
              </MenuList>
            </MenuPopover>
          </Menu>
          <MenuItem
            icon={junk && junk.notJunk ? <ShieldCheckmarkRegular /> : <ShieldErrorRegular />}
            disabled={!junk}
            onClick={() => junk && junk.onClick()}
          >
            {t(junk && junk.notJunk ? 'ribbon.notJunk' : 'ribbon.junk')}
          </MenuItem>
          <MenuDivider />
          <Menu>
            <MenuTrigger disableButtonEnhancement>
              <MenuItem icon={<TagRegular />} disabled={!actions.categories}>
                {t('ribbon.categorize')}
              </MenuItem>
            </MenuTrigger>
            <MenuPopover>
              <CategoryMenuList actions={actions} />
            </MenuPopover>
          </Menu>
          <MenuItem
            icon={marks?.isRead ? <MailUnreadRegular /> : <MailReadRegular />}
            disabled={!marks}
            secondaryContent={keysOf(marks?.isRead ? 'unread' : 'read')}
            onClick={() => marks && actions.setRead(!marks.isRead)}
          >
            {t(marks?.isRead ? 'menu.markUnread' : 'menu.markRead')}
          </MenuItem>
          <MenuItem
            icon={marks?.isFlagged ? <FlagFilled /> : <FlagRegular />}
            disabled={!marks}
            secondaryContent={keysOf('flag')}
            onClick={() => marks && actions.setFlagged(!marks.isFlagged)}
          >
            {t(marks?.isFlagged ? 'menu.unflag' : 'ribbon.flag')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
