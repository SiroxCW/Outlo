import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Input,
  Label,
  makeStyles,
  MessageBar,
  MessageBarBody,
  Radio,
  RadioGroup,
  Select,
  Spinner,
  tokens,
} from '@fluentui/react-components';
import { useRef, useState } from 'react';
import type {
  Account,
  AddAccountResult,
  AutoconfigResult,
  MailSecurity,
  WebAccountKind,
} from '@shared/api';
import {
  defaultImapPort,
  defaultSmtpPort,
  emailDomain,
  guessImapConfig,
  guessWebAccountKind,
} from '@shared/accounts';
import { t } from '../i18n';

const useStyles = makeStyles({
  content: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
  muted: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  address: { width: '100%' },
  message: { overflowWrap: 'anywhere' },
  problem: { color: tokens.colorPaletteRedForeground1 },
  mode: { display: 'block', fontWeight: tokens.fontWeightSemibold },
  modeText: { display: 'block', color: tokens.colorNeutralForeground3 },
  row: { display: 'flex', gap: tokens.spacingHorizontalS },
  field: { display: 'flex', flexDirection: 'column', gap: '4px', flexGrow: 1, minWidth: 0 },
  portField: { display: 'flex', flexDirection: 'column', gap: '4px', width: '84px', flexShrink: 0 },
  securityField: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    width: '124px',
    flexShrink: 0,
  },
  serverHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: tokens.spacingHorizontalS,
  },
  sectionLabel: { fontSize: tokens.fontSizeBase200, fontWeight: tokens.fontWeightSemibold },
  statusRow: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS },
});

type Mode = 'full' | 'web' | 'other';
type Step =
  | { kind: 'choose'; problem?: string }
  | { kind: 'waiting' }
  | { kind: 'checkingImap' }
  | Exclude<AddAccountResult, { status: 'added' }>;

type ImapField =
  'username' | 'imapHost' | 'imapPort' | 'imapSecurity' | 'smtpHost' | 'smtpPort' | 'smtpSecurity';

interface AddAccountDialogProps {
  secureStorage: boolean;
  // A web account that the full sign-in replaces once it works.
  replaces?: Account;
  onAdded(accountId: number): void;
  onClose(): void;
}

const VALID_EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function AddAccountDialog(props: AddAccountDialogProps) {
  const { secureStorage, replaces, onAdded, onClose } = props;
  const styles = useStyles();
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [mode, setMode] = useState<Mode>('full');
  const [email, setEmail] = useState('');
  // Undefined until the user chooses. Until then the address decides.
  const [chosenKind, setChosenKind] = useState<WebAccountKind>();
  const [copied, setCopied] = useState(false);
  const address = useRef<HTMLInputElement>(null);
  const accountKind = chosenKind ?? guessWebAccountKind(email);

  // Other (IMAP/SMTP) fields.
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('');
  const [imapHost, setImapHost] = useState('');
  const [imapPort, setImapPort] = useState('993');
  const [imapSecurity, setImapSecurity] = useState<MailSecurity>('ssl');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('465');
  const [smtpSecurity, setSmtpSecurity] = useState<MailSecurity>('ssl');
  const [discovering, setDiscovering] = useState(false);
  const [discoveryState, setDiscoveryState] = useState<'none' | 'found' | 'guess'>('none');
  // The provider of the address takes no password from a mail program.
  const [noPassword, setNoPassword] = useState(false);
  const touched = useRef<Set<ImapField>>(new Set());
  const lastDomain = useRef('');
  // The address the settings were last looked up for, and a number for every lookup, so the
  // answer to an earlier one does not arrive on top of a later one.
  const lookedUp = useRef('');
  const lookup = useRef(0);

  const applyAutoconfig = (result: AutoconfigResult, force: boolean) => {
    const canSet = (field: ImapField) => force || !touched.current.has(field);
    if (canSet('username')) setUsername(result.username);
    if (canSet('imapHost')) setImapHost(result.imapHost);
    if (canSet('imapPort')) setImapPort(String(result.imapPort));
    if (canSet('imapSecurity')) setImapSecurity(result.imapSecurity);
    if (canSet('smtpHost')) setSmtpHost(result.smtpHost);
    if (canSet('smtpPort')) setSmtpPort(String(result.smtpPort));
    if (canSet('smtpSecurity')) setSmtpSecurity(result.smtpSecurity);
    setDiscoveryState(result.found ? 'found' : 'guess');
    setNoPassword(result.noPassword === true);
  };

  // What the address alone tells, without asking anyone.
  const guessFrom = (value: string) => {
    const trimmed = value.trim();
    if (!VALID_EMAIL.test(trimmed)) {
      setDiscoveryState('none');
      setNoPassword(false);
      return;
    }
    const domain = emailDomain(trimmed);
    if (domain === lastDomain.current) return;
    lastDomain.current = domain;
    touched.current.clear();
    applyAutoconfig(guessImapConfig(trimmed), false);
  };

  // Looks the server settings of an address up on the internet. For that the address goes to
  // the mail provider its domain names. So this waits until the address is complete: it runs
  // when the field is left, on Enter and on request, never while the user types.
  const lookUp = (value: string, again = false) => {
    const trimmed = value.trim();
    if (!VALID_EMAIL.test(trimmed) || (!again && trimmed === lookedUp.current)) return;
    lookedUp.current = trimmed;
    const mine = ++lookup.current;
    setDiscovering(true);
    void window.outlo.accounts
      .discoverImap(trimmed)
      .then((result) => {
        if (mine === lookup.current) applyAutoconfig(result, false);
      })
      .catch(() => {
        // What the address alone told stays.
      })
      .finally(() => {
        if (mine === lookup.current) setDiscovering(false);
      });
  };

  const handleEmailChange = (value: string) => {
    setEmail(value);
    if (mode !== 'other') return;
    // The answer for the address as it was is of no use any more.
    lookup.current++;
    setDiscovering(false);
    guessFrom(value);
  };

  const redetect = () => {
    touched.current.clear();
    lookUp(email, true);
  };

  const signIn = async () => {
    setStep({ kind: 'waiting' });
    const result = await window.outlo.accounts.addMicrosoft();
    if (result.status === 'added') {
      // The full sign-in works now: the web mode of this account is no longer needed.
      if (replaces) await window.outlo.accounts.remove(replaces.id);
      onAdded(result.accountId);
    } else if (result.status === 'cancelled') setStep({ kind: 'choose' });
    else setStep(result);
  };

  const addWeb = async () => {
    const result = await window.outlo.accounts.addWeb(email, accountKind);
    if (result.status === 'added') onAdded(result.accountId);
    else if (result.status === 'failed') setStep({ kind: 'choose', problem: result.message });
  };

  const addImap = async () => {
    setStep({ kind: 'checkingImap' });
    const result = await window.outlo.accounts.addImap({
      email: email.trim(),
      displayName: displayName.trim() || email.trim(),
      username: username.trim() || email.trim(),
      password,
      imapHost: imapHost.trim(),
      imapPort: Number(imapPort),
      imapSecurity,
      smtpHost: smtpHost.trim(),
      smtpPort: Number(smtpPort),
      smtpSecurity,
    });
    if (result.status === 'added') {
      onAdded(result.accountId);
    } else if (result.status === 'cancelled') {
      setStep({ kind: 'choose' });
    } else if (result.status === 'failed') {
      // Keep the entered fields so the user can fix the password or server settings.
      setStep({ kind: 'choose', problem: result.message });
    }
  };

  const handleImapSecurityChange = (security: MailSecurity) => {
    touched.current.add('imapSecurity');
    setImapSecurity(security);
    if (!touched.current.has('imapPort') || imapPort === '993' || imapPort === '143') {
      setImapPort(String(defaultImapPort(security)));
    }
  };

  const handleSmtpSecurityChange = (security: MailSecurity) => {
    touched.current.add('smtpSecurity');
    setSmtpSecurity(security);
    if (
      !touched.current.has('smtpPort') ||
      smtpPort === '465' ||
      smtpPort === '587' ||
      smtpPort === '25'
    ) {
      setSmtpPort(String(defaultSmtpPort(security)));
    }
  };

  // An account that was just blocked belongs to an organization.
  const offerWeb = () => {
    setMode('web');
    setChosenKind('work');
    setStep({ kind: 'choose' });
  };

  const close = () => {
    if ('kind' in step && (step.kind === 'waiting' || step.kind === 'checkingImap')) {
      window.outlo.accounts.cancelAdd();
    }
    onClose();
  };

  // The app grants itself no clipboard permission, so the address is copied the classic way.
  const copy = () => {
    address.current?.select();
    setCopied(document.execCommand('copy'));
  };

  const choosing = 'kind' in step && step.kind === 'choose';
  const waiting = 'kind' in step && step.kind === 'waiting';
  const checkingImap = 'kind' in step && step.kind === 'checkingImap';
  const busy = waiting || checkingImap;
  const blocked = 'status' in step && step.status === 'blocked';
  const failed = 'status' in step && step.status === 'failed';
  const title = waiting
    ? t('add.waitingTitle')
    : blocked
      ? t('add.blockedTitle')
      : failed
        ? t('add.failedTitle')
        : t('add.title');
  const option = (name: string, text: string) => (
    <>
      <span className={styles.mode}>{name}</span>
      <span className={styles.modeText}>{text}</span>
    </>
  );

  const canSubmitImap =
    VALID_EMAIL.test(email.trim()) &&
    password.length > 0 &&
    imapHost.trim() !== '' &&
    Number(imapPort) > 0 &&
    smtpHost.trim() !== '' &&
    Number(smtpPort) > 0;

  return (
    <Dialog open modalType="modal" onOpenChange={(_event, data) => !data.open && close()}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{title}</DialogTitle>
          <DialogContent className={styles.content}>
            {/* Every kind of Microsoft account can be used either way. The user decides. */}
            {choosing && !replaces && (
              <RadioGroup
                value={mode}
                onChange={(_event, data) => {
                  setMode(data.value as Mode);
                  setStep({ kind: 'choose' });
                  // An address typed for another way to add the account is complete.
                  if (data.value === 'other') {
                    guessFrom(email);
                    lookUp(email);
                  }
                }}
              >
                <Radio value="full" label={option(t('add.modeFull'), t('add.modeFullText'))} />
                <Radio value="web" label={option(t('add.modeWeb'), t('add.modeWebText'))} />
                <Radio value="other" label={option(t('add.modeOther'), t('add.modeOtherText'))} />
              </RadioGroup>
            )}
            {choosing && mode === 'full' && (
              <>
                <span className={styles.muted}>{t('add.fullHint')}</span>
                {!secureStorage && (
                  <MessageBar intent="warning">
                    <MessageBarBody>{t('add.noKeyring')}</MessageBarBody>
                  </MessageBar>
                )}
              </>
            )}
            {choosing && mode === 'web' && (
              <>
                <Input
                  className={styles.address}
                  type="email"
                  placeholder={t('add.webEmail')}
                  aria-label={t('add.webEmail')}
                  value={email}
                  onChange={(_event, data) => setEmail(data.value)}
                  onKeyDown={(event) => event.key === 'Enter' && void addWeb()}
                />
                <RadioGroup
                  layout="horizontal"
                  value={accountKind}
                  onChange={(_event, data) => setChosenKind(data.value as WebAccountKind)}
                >
                  <Radio value="work" label={t('add.kindWork')} />
                  <Radio value="personal" label={t('add.kindPersonal')} />
                </RadioGroup>
                <span className={styles.muted}>{t('add.webHint')}</span>
                <span className={styles.muted}>{t('add.webLimits')}</span>
                {step.problem && <span className={styles.problem}>{step.problem}</span>}
              </>
            )}
            {choosing && mode === 'other' && (
              <>
                <Input
                  className={styles.address}
                  type="email"
                  placeholder={t('add.imapEmail')}
                  aria-label={t('add.imapEmail')}
                  value={email}
                  onChange={(_event, data) => handleEmailChange(data.value)}
                  onBlur={() => lookUp(email)}
                  onKeyDown={(event) => event.key === 'Enter' && lookUp(email)}
                />
                <div className={styles.row}>
                  <div className={styles.field}>
                    <Input
                      placeholder={t('add.imapName')}
                      aria-label={t('add.imapName')}
                      value={displayName}
                      onChange={(_event, data) => setDisplayName(data.value)}
                    />
                  </div>
                  <div className={styles.field}>
                    <Input
                      type="password"
                      placeholder={t('add.imapPassword')}
                      aria-label={t('add.imapPassword')}
                      value={password}
                      onChange={(_event, data) => setPassword(data.value)}
                      onKeyDown={(event) =>
                        event.key === 'Enter' && canSubmitImap && void addImap()
                      }
                    />
                  </div>
                </div>
                {discovering && (
                  <div className={styles.statusRow}>
                    <Spinner size="extra-tiny" />
                    <span className={styles.muted}>{t('add.imapDiscovering')}</span>
                  </div>
                )}
                {!discovering && discoveryState === 'found' && (
                  <div className={styles.serverHeader}>
                    <span className={styles.muted}>{t('add.imapDiscovered')}</span>
                    <Button size="small" appearance="subtle" onClick={redetect}>
                      {t('add.imapRedetect')}
                    </Button>
                  </div>
                )}
                {!discovering && discoveryState === 'guess' && (
                  <div className={styles.serverHeader}>
                    <span className={styles.muted}>{t('add.imapGuessed')}</span>
                    <Button size="small" appearance="subtle" onClick={redetect}>
                      {t('add.imapRedetect')}
                    </Button>
                  </div>
                )}
                <div className={styles.field}>
                  <Label className={styles.sectionLabel} htmlFor="imap-username">
                    {t('add.imapUsername')}
                  </Label>
                  <Input
                    id="imap-username"
                    value={username}
                    onChange={(_event, data) => {
                      touched.current.add('username');
                      setUsername(data.value);
                    }}
                  />
                </div>
                <div className={styles.field}>
                  <span className={styles.sectionLabel}>{t('add.imapIncoming')}</span>
                  <div className={styles.row}>
                    <div className={styles.field}>
                      <Input
                        placeholder={t('add.imapHost')}
                        aria-label={`${t('add.imapIncoming')} ${t('add.imapHost')}`}
                        value={imapHost}
                        onChange={(_event, data) => {
                          touched.current.add('imapHost');
                          setImapHost(data.value);
                        }}
                      />
                    </div>
                    <div className={styles.portField}>
                      <Input
                        type="number"
                        placeholder={t('add.imapPort')}
                        aria-label={`${t('add.imapIncoming')} ${t('add.imapPort')}`}
                        value={imapPort}
                        onChange={(_event, data) => {
                          touched.current.add('imapPort');
                          setImapPort(data.value);
                        }}
                      />
                    </div>
                    <div className={styles.securityField}>
                      <Select
                        aria-label={`${t('add.imapIncoming')} ${t('add.imapSecurity')}`}
                        value={imapSecurity}
                        onChange={(_event, data) =>
                          handleImapSecurityChange(data.value as MailSecurity)
                        }
                      >
                        <option value="ssl">{t('add.securitySsl')}</option>
                        <option value="starttls">{t('add.securityStarttls')}</option>
                        <option value="none">{t('add.securityNone')}</option>
                      </Select>
                    </div>
                  </div>
                </div>
                <div className={styles.field}>
                  <span className={styles.sectionLabel}>{t('add.imapOutgoing')}</span>
                  <div className={styles.row}>
                    <div className={styles.field}>
                      <Input
                        placeholder={t('add.imapHost')}
                        aria-label={`${t('add.imapOutgoing')} ${t('add.imapHost')}`}
                        value={smtpHost}
                        onChange={(_event, data) => {
                          touched.current.add('smtpHost');
                          setSmtpHost(data.value);
                        }}
                      />
                    </div>
                    <div className={styles.portField}>
                      <Input
                        type="number"
                        placeholder={t('add.imapPort')}
                        aria-label={`${t('add.imapOutgoing')} ${t('add.imapPort')}`}
                        value={smtpPort}
                        onChange={(_event, data) => {
                          touched.current.add('smtpPort');
                          setSmtpPort(data.value);
                        }}
                      />
                    </div>
                    <div className={styles.securityField}>
                      <Select
                        aria-label={`${t('add.imapOutgoing')} ${t('add.imapSecurity')}`}
                        value={smtpSecurity}
                        onChange={(_event, data) =>
                          handleSmtpSecurityChange(data.value as MailSecurity)
                        }
                      >
                        <option value="ssl">{t('add.securitySsl')}</option>
                        <option value="starttls">{t('add.securityStarttls')}</option>
                        <option value="none">{t('add.securityNone')}</option>
                      </Select>
                    </div>
                  </div>
                </div>
                {noPassword && (
                  <MessageBar intent="warning">
                    <MessageBarBody>{t('add.imapNoPassword')}</MessageBarBody>
                  </MessageBar>
                )}
                {(imapSecurity === 'none' || smtpSecurity === 'none') && (
                  <MessageBar intent="warning">
                    <MessageBarBody>{t('add.imapUnencrypted')}</MessageBarBody>
                  </MessageBar>
                )}
                {!secureStorage && (
                  <MessageBar intent="warning">
                    <MessageBarBody>{t('add.noKeyring')}</MessageBarBody>
                  </MessageBar>
                )}
                {step.problem && <span className={styles.problem}>{step.problem}</span>}
              </>
            )}
            {waiting && <Spinner labelPosition="after" label={t('add.waiting')} />}
            {checkingImap && <Spinner labelPosition="after" label={t('add.imapChecking')} />}
            {blocked && (
              <>
                <span>{t('add.blocked')}</span>
                <Input
                  ref={address}
                  className={styles.address}
                  readOnly
                  value={step.adminConsentUrl}
                  onFocus={(event) => event.target.select()}
                />
                <span className={styles.muted}>{t('add.blockedHint')}</span>
                {!replaces && <span>{t('add.webOffer')}</span>}
              </>
            )}
            {failed && <span className={styles.message}>{step.message}</span>}
          </DialogContent>
          <DialogActions>
            {choosing && mode === 'full' && (
              <Button appearance="primary" onClick={() => void signIn()}>
                {t('add.microsoft')}
              </Button>
            )}
            {choosing && mode === 'web' && (
              <Button
                appearance="primary"
                disabled={email.trim() === ''}
                onClick={() => void addWeb()}
              >
                {t('add.webAdd')}
              </Button>
            )}
            {choosing && mode === 'other' && (
              <Button appearance="primary" disabled={!canSubmitImap} onClick={() => void addImap()}>
                {t('add.webAdd')}
              </Button>
            )}
            {blocked && !replaces && (
              <Button appearance="primary" onClick={offerWeb}>
                {t('add.useWeb')}
              </Button>
            )}
            {blocked && (
              <Button appearance={replaces ? 'primary' : 'secondary'} onClick={copy}>
                {copied ? t('add.copied') : t('add.copy')}
              </Button>
            )}
            {failed && (
              <Button appearance="primary" onClick={() => void signIn()}>
                {t('add.retry')}
              </Button>
            )}
            <Button onClick={close}>{busy ? t('action.cancel') : t('action.close')}</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
