import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
} from '@fluentui/react-components';
import { t } from '../i18n';

// Says where profile pictures come from before they are switched on: unlike everything else
// the list shows, they are fetched from the internet.
export function AvatarsDialog({ onTurnOn, onClose }: { onTurnOn(): void; onClose(): void }) {
  return (
    <Dialog open onOpenChange={(_event, data) => !data.open && onClose()}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t('avatars.title')}</DialogTitle>
          <DialogContent>
            <p>{t('avatars.text')}</p>
            <p>{t('avatars.where')}</p>
            <p>{t('avatars.junk')}</p>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" onClick={onTurnOn}>
              {t('avatars.turnOn')}
            </Button>
            <Button onClick={onClose}>{t('action.cancel')}</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
