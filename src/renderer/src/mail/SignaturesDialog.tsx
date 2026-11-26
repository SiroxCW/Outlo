import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Dropdown,
  Field,
  Input,
  makeStyles,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Option,
  tokens,
} from '@fluentui/react-components';
import { AddRegular, DeleteRegular, SaveRegular } from '@fluentui/react-icons';
import { EditorContent, useEditor } from '@tiptap/react';
import { useState } from 'react';
import { MAX_SIGNATURE_NAME, type Account, type Signature } from '@shared/api';
import { useSignatures } from '../core/useSignatures';
import { t } from '../i18n';
import { FormatBar } from './FormatBar';
import { mailTextKit } from './textKit';

const useStyles = makeStyles({
  surface: { maxWidth: '720px' },
  content: { display: 'flex', flexDirection: 'column', gap: '12px' },
  row: { display: 'flex', alignItems: 'flex-end', gap: '8px' },
  grow: { flexGrow: 1, minWidth: 0 },
  heading: {
    margin: '8px 0 0',
    fontSize: tokens.fontSizeBase400,
    fontWeight: tokens.fontWeightSemibold,
  },
  box: {
    display: 'flex',
    flexDirection: 'column',
    border: `1px solid ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusMedium,
    ':focus-within': { border: `1px solid ${tokens.colorCompoundBrandStroke}` },
  },
  toolbar: { padding: '4px 4px 0' },
  // Written as in the draft.
  editor: {
    '& .ProseMirror': {
      minHeight: '120px',
      maxHeight: '240px',
      overflowY: 'auto',
      padding: '8px 12px',
      outline: 'none',
      fontFamily: 'Aptos, Calibri, Helvetica, sans-serif',
      fontSize: '16px',
      lineHeight: '1.4',
      overflowWrap: 'anywhere',
    },
    '& .ProseMirror p': { margin: 0 },
    '& .ProseMirror ul, & .ProseMirror ol': { margin: 0, paddingLeft: '28px' },
    '& .ProseMirror a': { color: tokens.colorBrandForegroundLink },
  },
  actions: { display: 'flex', gap: '8px' },
  defaults: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' },
});

const NONE = 'none';

interface SignaturesDialogProps {
  // The accounts with their mail in the app. Those in web mode have the signatures of Outlook
  // on the web.
  accounts: Account[];
  // The account to start with, like the one of the open draft.
  accountId: number | undefined;
  onClose(): void;
}

// The signature in the editor: a saved one by its ID, or a new one.
interface Editing {
  id: number | undefined;
  name: string;
}

// Writes, changes and removes signatures, and picks those new mail and replies start with, as
// the signature settings of Outlook. Pictures in signatures are not supported yet.
export function SignaturesDialog(props: SignaturesDialogProps) {
  const { signatures, reload } = useSignatures();
  // It opens once they are loaded, a moment later.
  if (!signatures) return null;
  return <SignaturesForm {...props} signatures={signatures} reload={reload} />;
}

interface SignaturesFormProps extends SignaturesDialogProps {
  signatures: Signature[];
  reload(): void;
}

function SignaturesForm({
  accounts,
  accountId: initial,
  onClose,
  signatures,
  reload,
}: SignaturesFormProps) {
  const styles = useStyles();
  const [accountId, setAccountId] = useState(
    () => (accounts.find((account) => account.id === initial) ?? accounts[0])?.id,
  );
  // The first signature of the account opens first.
  const [first] = useState(() => signatures.find((signature) => signature.accountId === accountId));
  const [editing, setEditing] = useState<Editing>({ id: first?.id, name: first?.name ?? '' });
  const [dirty, setDirty] = useState(false);
  const [failed, setFailed] = useState(false);
  // A step that waits while the user decides about the changes not saved yet.
  const [waiting, setWaiting] = useState<{ run(): void }>();
  const editor = useEditor({
    extensions: [mailTextKit()],
    content: first?.html ?? '',
    editorProps: { attributes: { 'aria-label': t('signatures.text'), role: 'textbox' } },
    onUpdate: () => setDirty(true),
  });

  const own = signatures.filter((signature) => signature.accountId === accountId);
  const forNew = own.find((signature) => signature.forNew)?.id;
  const forReplies = own.find((signature) => signature.forReplies)?.id;

  const load = (signature: Signature | undefined) => {
    setEditing({ id: signature?.id, name: signature?.name ?? '' });
    editor?.commands.setContent(signature?.html ?? '', { emitUpdate: false });
    setDirty(false);
    setFailed(false);
  };

  // Runs the step, but asks first when the signature has changes not saved yet.
  const leave = (run: () => void) => (dirty ? setWaiting({ run }) : run());
  const go = (run: () => void) => {
    setWaiting(undefined);
    run();
  };

  const name = editing.name.trim();
  const save = async (): Promise<boolean> => {
    if (!editor || accountId === undefined || name === '') return false;
    const html = editor.isEmpty ? '' : editor.getHTML();
    const id = await window.outlo
      .request('signatures.save', { id: editing.id, accountId, name, html })
      .catch(() => null);
    if (id === null) {
      setFailed(true);
      return false;
    }
    setEditing({ id, name });
    setDirty(false);
    reload();
    return true;
  };

  const remove = async () => {
    const id = editing.id;
    if (id !== undefined) {
      await window.outlo.request('signatures.delete', { id }).catch(() => undefined);
      reload();
    }
    load(own.find((signature) => signature.id !== id));
  };

  const setDefault = (which: 'forNew' | 'forReplies', value: string) => {
    if (accountId === undefined) return;
    const chosen = value === NONE ? null : Number(value);
    const next = { forNew: forNew ?? null, forReplies: forReplies ?? null, [which]: chosen };
    void window.outlo
      .request('signatures.setDefaults', { accountId, ...next })
      .then(reload, () => undefined);
  };

  const defaultChoice = (which: 'forNew' | 'forReplies', selected: number | undefined) => (
    <Field label={t(which === 'forNew' ? 'signatures.forNew' : 'signatures.forReplies')}>
      <Dropdown
        value={own.find((signature) => signature.id === selected)?.name ?? t('signatures.none')}
        selectedOptions={[selected === undefined ? NONE : String(selected)]}
        onOptionSelect={(_event, data) => data.optionValue && setDefault(which, data.optionValue)}
      >
        <Option value={NONE}>{t('signatures.none')}</Option>
        {own.map((signature) => (
          <Option key={signature.id} value={String(signature.id)}>
            {signature.name}
          </Option>
        ))}
      </Dropdown>
    </Field>
  );

  return (
    <Dialog open onOpenChange={(_event, data) => !data.open && leave(onClose)}>
      <DialogSurface className={styles.surface}>
        <DialogBody>
          <DialogTitle>{t('signatures.title')}</DialogTitle>
          <DialogContent className={styles.content}>
            {accounts.length > 1 && (
              <Field label={t('signatures.account')}>
                <Dropdown
                  value={accounts.find((account) => account.id === accountId)?.email ?? ''}
                  selectedOptions={accountId === undefined ? [] : [String(accountId)]}
                  onOptionSelect={(_event, data) => {
                    const next = Number(data.optionValue);
                    if (next === accountId) return;
                    leave(() => {
                      setAccountId(next);
                      load(signatures.find((signature) => signature.accountId === next));
                    });
                  }}
                >
                  {accounts.map((account) => (
                    <Option key={account.id} value={String(account.id)}>
                      {account.email}
                    </Option>
                  ))}
                </Dropdown>
              </Field>
            )}

            <h2 className={styles.heading}>{t('signatures.edit')}</h2>
            <div className={styles.row}>
              <Field className={styles.grow} label={t('signatures.pick')}>
                <Dropdown
                  disabled={own.length === 0}
                  placeholder={t('signatures.new')}
                  value={own.find((signature) => signature.id === editing.id)?.name ?? ''}
                  selectedOptions={editing.id === undefined ? [] : [String(editing.id)]}
                  onOptionSelect={(_event, data) => {
                    const id = Number(data.optionValue);
                    if (id === editing.id) return;
                    leave(() => load(own.find((signature) => signature.id === id)));
                  }}
                >
                  {own.map((signature) => (
                    <Option key={signature.id} value={String(signature.id)}>
                      {signature.name}
                    </Option>
                  ))}
                </Dropdown>
              </Field>
              <Button
                icon={<AddRegular />}
                disabled={editing.id === undefined && !dirty}
                onClick={() => leave(() => load(undefined))}
              >
                {t('signatures.new')}
              </Button>
            </div>
            <Field label={t('signatures.name')} required>
              <Input
                value={editing.name}
                maxLength={MAX_SIGNATURE_NAME}
                onChange={(_event, data) => {
                  setEditing((current) => ({ ...current, name: data.value }));
                  setDirty(true);
                }}
              />
            </Field>
            <div className={styles.box}>
              {editor && <FormatBar editor={editor} className={styles.toolbar} />}
              <EditorContent editor={editor} className={styles.editor} />
            </div>
            {failed && (
              <MessageBar intent="error">
                <MessageBarBody>{t('signatures.saveFailed')}</MessageBarBody>
              </MessageBar>
            )}
            {waiting ? (
              <MessageBar intent="warning">
                <MessageBarBody>{t('signatures.unsaved')}</MessageBarBody>
                <MessageBarActions>
                  <Button
                    size="small"
                    disabled={name === ''}
                    onClick={() => void save().then((saved) => saved && go(waiting.run))}
                  >
                    {t('signatures.save')}
                  </Button>
                  <Button size="small" onClick={() => go(waiting.run)}>
                    {t('signatures.dontSave')}
                  </Button>
                  <Button size="small" onClick={() => setWaiting(undefined)}>
                    {t('action.cancel')}
                  </Button>
                </MessageBarActions>
              </MessageBar>
            ) : (
              <div className={styles.actions}>
                <Button
                  appearance="primary"
                  icon={<SaveRegular />}
                  disabled={!dirty || name === ''}
                  onClick={() => void save()}
                >
                  {t('signatures.save')}
                </Button>
                <Button
                  icon={<DeleteRegular />}
                  disabled={editing.id === undefined && !dirty}
                  onClick={() => void remove()}
                >
                  {t('signatures.delete')}
                </Button>
              </div>
            )}

            <h2 className={styles.heading}>{t('signatures.defaults')}</h2>
            <div className={styles.defaults}>
              {defaultChoice('forNew', forNew)}
              {defaultChoice('forReplies', forReplies)}
            </div>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => leave(onClose)}>{t('action.close')}</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
