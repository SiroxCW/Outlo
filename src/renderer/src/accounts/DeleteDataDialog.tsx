import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Spinner,
} from '@fluentui/react-components';
import { useState } from 'react';
import { t } from '../i18n';

// Asks before everything the app keeps on this computer is deleted. The window reloads then.
export function DeleteDataDialog({ onClose }: { onClose(): void }) {
  const [deleting, setDeleting] = useState(false);
  const remove = () => {
    setDeleting(true);
    void window.outlo.session.deleteAllData().finally(onClose);
  };
  return (
    <Dialog open onOpenChange={(_event, data) => !data.open && !deleting && onClose()}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t('deleteData.title')}</DialogTitle>
          <DialogContent>
            <p>{t('deleteData.text')}</p>
            <p>{t('deleteData.unsent')}</p>
            <p>{t('deleteData.provider')}</p>
          </DialogContent>
          <DialogActions>
            <Button
              appearance="primary"
              disabled={deleting}
              icon={deleting ? <Spinner size="tiny" /> : undefined}
              onClick={remove}
            >
              {t(deleting ? 'deleteData.deleting' : 'deleteData.confirm')}
            </Button>
            <Button disabled={deleting} onClick={onClose}>
              {t('action.cancel')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
