import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  makeStyles,
} from '@fluentui/react-components';
import { useState, type FormEvent } from 'react';
import { toLinkUrl } from '@shared/links';
import { t } from '../i18n';

const useStyles = makeStyles({
  content: { display: 'flex', flexDirection: 'column', gap: '12px' },
});

export interface LinkTarget {
  text: string;
  href: string;
}

interface LinkDialogProps {
  initial: LinkTarget;
  onInsert(link: LinkTarget): void;
  // Set when the selection is a link already.
  onRemove?(): void;
  onCancel(): void;
}

// Asks for the text and the address of a link, as Outlook's Insert link.
export function LinkDialog({ initial, onInsert, onRemove, onCancel }: LinkDialogProps) {
  const styles = useStyles();
  const [text, setText] = useState(initial.text);
  const [address, setAddress] = useState(initial.href);
  const [invalid, setInvalid] = useState(false);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const href = toLinkUrl(address);
    if (!href) return setInvalid(true);
    onInsert({ text: text.trim() === '' ? href.replace(/^mailto:/i, '') : text, href });
  };

  return (
    <Dialog open onOpenChange={(_event, data) => !data.open && onCancel()}>
      <DialogSurface>
        <form onSubmit={submit}>
          <DialogBody>
            <DialogTitle>{t('compose.linkTitle')}</DialogTitle>
            <DialogContent className={styles.content}>
              <Field label={t('compose.linkText')}>
                <Input value={text} onChange={(_event, data) => setText(data.value)} />
              </Field>
              <Field
                label={t('compose.linkAddress')}
                validationMessage={invalid ? t('compose.linkInvalid') : undefined}
              >
                <Input
                  value={address}
                  autoFocus
                  onChange={(_event, data) => {
                    setAddress(data.value);
                    setInvalid(false);
                  }}
                />
              </Field>
            </DialogContent>
            <DialogActions>
              {onRemove && <Button onClick={onRemove}>{t('compose.linkRemove')}</Button>}
              <Button appearance="primary" type="submit" disabled={address.trim() === ''}>
                {t('compose.linkInsert')}
              </Button>
              <Button onClick={onCancel}>{t('action.cancel')}</Button>
            </DialogActions>
          </DialogBody>
        </form>
      </DialogSurface>
    </Dialog>
  );
}
