import { Menu, MenuItem, MenuList, MenuPopover } from '@fluentui/react-components';
import { useMemo } from 'react';
import { t } from '../i18n';
import type { PictureSize } from './editorPicture';

// The sizes Outlook offers for a picture: small, as wide as the text of a mail at most, and as
// large as the picture is.
const SMALL_WIDTH = 200;
export const BEST_FIT_WIDTH = 640;

interface PictureMenuProps {
  at: { x: number; y: number };
  natural: PictureSize;
  onSize(width: number): void;
  onClose(): void;
}

// The menu of the right mouse button on a picture in a draft.
export function PictureMenu({ at, natural, onSize, onClose }: PictureMenuProps) {
  // The menu opens at the mouse, as if at a point of zero size.
  const target = useMemo(
    () => ({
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
    }),
    [at],
  );
  const sizes = [
    { label: t('compose.pictureSmall'), width: Math.min(natural.width, SMALL_WIDTH) },
    { label: t('compose.pictureFit'), width: Math.min(natural.width, BEST_FIT_WIDTH) },
    { label: t('compose.pictureOriginal'), width: natural.width },
  ];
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
          {sizes.map((size) => (
            <MenuItem key={size.label} onClick={() => onSize(size.width)}>
              {size.label}
            </MenuItem>
          ))}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
