import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Dropdown,
  makeStyles,
  MessageBar,
  MessageBarBody,
  mergeClasses,
  Option,
  Spinner,
  tokens,
  Tooltip,
} from '@fluentui/react-components';
import { DeleteRegular, MoreHorizontalRegular, SendRegular } from '@fluentui/react-icons';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import {
  MAX_ATTACHMENT_SIZE,
  MAX_PICTURE_SIZE,
  PICTURE_TYPES,
  type Account,
  type Draft,
  type DraftAttachment,
  type DraftContent,
  type InlineImage,
  type NewFile,
  type SendRefusal,
} from '@shared/api';
import { htmlToPlainText, plainTextToHtml } from '@shared/plain-text';
import { useCoreEvents } from '../core/events';
import { t } from '../i18n';
import { isValidAddress } from './addresses';
import { clearActiveCompose, setActiveCompose, type ComposeActions } from './composeActions';
import { DraftAttachments } from './DraftAttachments';
import { Picture, takeOwnSource, textSerializer, type PictureSize } from './editorPicture';
import { BEST_FIT_WIDTH, PictureMenu } from './PictureMenu';
import { formatAddress } from './format';
import { LinkDialog, type LinkTarget } from './LinkDialog';
import { darkTheme, lightTheme } from '../theme';
import { MessageBody } from './MessageBody';
import { RecipientField } from './RecipientField';
import { commandOf, withKeys } from '../shell/shortcuts';
import { prepareMail } from './sanitize';
import { FormatBar } from './FormatBar';
import { mailTextKit, plainTextKit } from './textKit';

// A draft is saved this long after the user stopped typing, and at the latest this long after
// the first change that was not saved.
const SAVE_PAUSE = 1500;
const SAVE_LONGEST = 10_000;
// Words that say something is attached, in English and German. Outlook asks before such a
// message goes without files.
// A wider picture is shown at this width in the mail, as it would not fit the reader's window.
const MAX_PICTURE_WIDTH = BEST_FIT_WIDTH;
const MENTIONS_ATTACHMENT =
  /\b(attached|attachments?|enclosed)\b|\b(anhang|anhänge|angehängt|anbei|beigefügt)\b/i;

const useStyles = makeStyles({
  card: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow2,
    overflow: 'hidden',
  },
  fill: { flexGrow: 1, minHeight: 0 },
  fit: { flexShrink: 0 },
  loading: { padding: '24px', alignSelf: 'flex-start' },
  gone: { padding: '24px', color: tokens.colorNeutralForeground3 },
  actions: {
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '12px 24px 8px',
  },
  status: {
    marginLeft: 'auto',
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
  },
  error: { color: tokens.colorPaletteRedForeground1 },
  notice: { flexShrink: 0, margin: '0 24px 8px' },
  fields: { flexShrink: 0, padding: '0 24px' },
  from: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    minHeight: '36px',
    color: tokens.colorNeutralForeground2,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  fromLabel: { width: '32px' },
  // The choice of the sender looks like the lines below it: no box, the line of the row below.
  // In a narrow pane the address is cut, so the arrow stays in sight.
  sender: { minWidth: '0', marginLeft: `calc(-1 * ${tokens.spacingHorizontalS})` },
  senderButton: { gridTemplateColumns: '[content] minmax(0, 1fr) [icon] auto [end]' },
  senderText: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  senderOption: { whiteSpace: 'nowrap' },
  lineButton: { minWidth: 'auto' },
  subject: {
    width: '100%',
    boxSizing: 'border-box',
    minHeight: '40px',
    border: 'none',
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    outline: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: tokens.fontSizeBase400,
    ':focus': { borderBottomColor: tokens.colorBrandStroke1 },
  },
  toolbar: { padding: '6px 20px 0' },
  plainNote: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  // Alone in the pane, the text scrolls inside the card.
  body: { display: 'flex', flexDirection: 'column' },
  scroll: { flexGrow: 1, minHeight: 0, overflowY: 'auto' },
  editor: {
    '& .ProseMirror': {
      minHeight: '160px',
      padding: '12px 24px',
      outline: 'none',
      fontFamily: 'Aptos, Calibri, Helvetica, sans-serif',
      fontSize: '16px',
      lineHeight: '1.4',
      overflowWrap: 'anywhere',
    },
    '& .ProseMirror p': { margin: 0 },
    '& .ProseMirror ul, & .ProseMirror ol': { margin: 0, paddingLeft: '28px' },
    '& .ProseMirror blockquote': {
      margin: '0 0 0 4px',
      paddingLeft: '12px',
      borderLeft: `3px solid ${tokens.colorNeutralStroke1}`,
    },
    '& .ProseMirror a': { color: tokens.colorBrandForegroundLink },
    '& .ProseMirror .picture': {
      display: 'inline-block',
      position: 'relative',
      maxWidth: '100%',
      lineHeight: 0,
      verticalAlign: 'bottom',
    },
    '& .ProseMirror .picture img': { maxWidth: '100%', height: 'auto' },
    '& .ProseMirror .picture.ProseMirror-selectednode img': {
      outline: `2px solid ${tokens.colorBrandStroke1}`,
    },
    // The handles at the corners of a picture the user clicked, to make it larger or smaller.
    '& .ProseMirror .picture .handle': {
      display: 'none',
      position: 'absolute',
      width: '10px',
      height: '10px',
      boxSizing: 'border-box',
      borderRadius: '2px',
      border: `1.5px solid ${tokens.colorBrandStroke1}`,
      backgroundColor: tokens.colorNeutralBackground1,
      touchAction: 'none',
    },
    '& .ProseMirror .picture.ProseMirror-selectednode .handle': { display: 'block' },
    '& .ProseMirror .picture .nw': { left: '-5px', top: '-5px', cursor: 'nwse-resize' },
    '& .ProseMirror .picture .ne': { right: '-5px', top: '-5px', cursor: 'nesw-resize' },
    '& .ProseMirror .picture .sw': { left: '-5px', bottom: '-5px', cursor: 'nesw-resize' },
    '& .ProseMirror .picture .se': { right: '-5px', bottom: '-5px', cursor: 'nwse-resize' },
    '& .ProseMirror .picture.resizing': { cursor: 'nwse-resize' },
    // A picture on the internet, which the editor does not load, or one that is not here.
    '& .ProseMirror .picture.missing img': {
      display: 'inline-block',
      minWidth: '24px',
      minHeight: '24px',
      outline: `1px dashed ${tokens.colorNeutralStroke1}`,
    },
    '& .ProseMirror .picture.missing .handle': { display: 'none' },
  },
  history: { alignSelf: 'flex-start', margin: '0 20px 12px' },
  // Shown over the draft while files are dragged onto it.
  drop: {
    position: 'absolute',
    inset: '4px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: `2px dashed ${tokens.colorBrandStroke1}`,
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1,
    opacity: 0.92,
    color: tokens.colorBrandForeground1,
    fontSize: tokens.fontSizeBase400,
    pointerEvents: 'none',
  },
  // Pictures dragged onto the text: only a frame, so the place they go to stays visible.
  dropText: {
    position: 'absolute',
    inset: '4px',
    border: `2px dashed ${tokens.colorBrandStroke1}`,
    borderRadius: tokens.borderRadiusLarge,
    pointerEvents: 'none',
  },
  quote: { padding: '0 0 12px' },
});

// React may mount an editor again right after it unmounted it, as it does during development.
// Closing waits a moment, so a draft that is opened again at once is not closed.
const closing = new Map<number, number>();

function closeLater(id: number, content: DraftContent | undefined): void {
  closing.set(
    id,
    window.setTimeout(() => {
      closing.delete(id);
      void window.outlo.request('drafts.close', { id, content });
    }, 0),
  );
}

function keepOpen(id: number): void {
  window.clearTimeout(closing.get(id));
  closing.delete(id);
}

// The draft that came of a change of the sender. Its editor starts with the focus where the
// user was, on the choice of the sender.
let senderChanged: number | undefined;

// A message just sent, and how long it can still be taken back.
export interface SentMessage {
  id: number;
  undoMs: number;
}

interface ComposeProps {
  // The ID of the draft's message.
  id: number;
  // Fill: alone in the pane. Fit: a card of a conversation.
  size: 'fill' | 'fit';
  dark: boolean;
  // The accounts a mail can be written from. With more than one, a new mail offers the choice.
  senders: Account[];
  // In All inboxes, own addresses are shown next to their name.
  ownAddresses?: ReadonlySet<string>;
  // The draft was sent or thrown away. Its source is the message it answered, if that is stored.
  onClosed(sourceId: number | null, sent?: SentMessage): void;
  // The draft goes on as another one, in the account of the sender the user chose.
  onMoved(id: number): void;
}

const refusal = (reason: SendRefusal) =>
  ({
    noRecipients: t('compose.noRecipients'),
    invalidAddress: t('compose.invalidRecipients'),
    attachmentRefused: t('compose.attachmentRefused'),
    gone: t('compose.gone'),
  })[reason];

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');
// Drops of files the draft took, which the editor then leaves alone.
const droppedFiles = new WeakSet<Event>();
const isPicture = (file: File) => PICTURE_TYPES.test(file.type);
const inText = (target: EventTarget) =>
  target instanceof Element && target.closest('.ProseMirror') !== null;

// A picture as the text shows it, with the size it is shown at.
async function readPicture(file: File) {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('The picture could not be read'));
    reader.readAsDataURL(file);
  });
  const size = await new Promise<{ width: number; height: number } | null>((resolve) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => resolve(null);
    image.src = dataUrl;
  });
  const shown =
    size && size.width > MAX_PICTURE_WIDTH
      ? {
          width: String(MAX_PICTURE_WIDTH),
          height: String(Math.round((size.height * MAX_PICTURE_WIDTH) / size.width)),
        }
      : {};
  return { dataUrl, shown };
}

// The text as HTML. It is built in a document of its own, as a picture would start to load in
// the page's own document even before it is shown.
function textHtml(editor: Editor): string {
  const detached = document.implementation.createHTMLDocument('');
  const container = detached.createElement('div');
  const serializer = textSerializer(editor.schema);
  container.append(serializer.serializeFragment(editor.state.doc.content, { document: detached }));
  return container.innerHTML;
}

// The text of a plain text draft: a line for each paragraph.
function plainTextOf(editor: Editor): string {
  return editor.getText({ blockSeparator: '\n' }).replace(/\u00a0/g, ' ');
}

// What would be lost by writing a draft in plain text: formatting, links and pictures in the
// text, and the look of the earlier message below it.
const losesFormatting = (html: string, quote: string) =>
  quote !== '' || /<(?!\/?(p|br)\b)[a-z]/i.test(html);

// A file a picture of pasted HTML came as.
function pastedFile(src: string): NewFile | null {
  const match = /^data:(image\/[a-z+.-]+);base64,([a-z0-9+/=\s]+)$/i.exec(src);
  if (!match || !PICTURE_TYPES.test(match[1]!)) return null;
  const binary = atob(match[2]!.replace(/\s/g, ''));
  if (binary.length > MAX_PICTURE_SIZE) return null;
  const type = match[1]!.toLowerCase();
  return {
    name: `image.${type.slice(6).replace('jpeg', 'jpg')}`,
    contentType: type,
    content: Uint8Array.from(binary, (sign) => sign.charCodeAt(0)),
  };
}

// A draft in the editor, as in the reading pane of Outlook.
export function Compose({
  id,
  size,
  dark,
  senders,
  ownAddresses,
  onClosed,
  onMoved,
}: ComposeProps) {
  const styles = useStyles();
  // Failed: a draft written elsewhere whose text could not be fetched.
  const [loaded, setLoaded] = useState<{ id: number; draft: Draft | null | 'failed' }>();
  useEffect(() => {
    let current = true;
    void window.outlo.request('drafts.open', { id }).then(
      (draft) => current && setLoaded({ id, draft }),
      () => current && setLoaded({ id, draft: 'failed' }),
    );
    return () => {
      current = false;
    };
  }, [id]);

  const card = mergeClasses(styles.card, size === 'fill' ? styles.fill : styles.fit);
  if (loaded?.id !== id) {
    return (
      <div className={card}>
        <Spinner className={styles.loading} size="tiny" label={t('compose.loading')} />
      </div>
    );
  }
  if (!loaded.draft || loaded.draft === 'failed') {
    const text = loaded.draft ? t('compose.unavailable') : t('compose.gone');
    return <div className={mergeClasses(card, styles.gone)}>{text}</div>;
  }
  // A draft in another format starts a new editor, which knows other formatting.
  return (
    <DraftEditor
      key={`${id}-${loaded.draft.plainText ? 'text' : 'html'}`}
      draft={loaded.draft}
      size={size}
      dark={dark}
      senders={senders}
      ownAddresses={ownAddresses}
      onClosed={onClosed}
      onFormat={(draft) => setLoaded({ id, draft })}
      onSender={(draft) => {
        // The new draft is here already, so its editor opens without a wait.
        setLoaded({ id: draft.id, draft });
        onMoved(draft.id);
      }}
    />
  );
}

type Fields = Omit<DraftContent, 'text'>;

interface DraftEditorProps extends Omit<ComposeProps, 'id' | 'onMoved'> {
  draft: Draft;
  // The draft is written in the other format now.
  onFormat(draft: Draft): void;
  // The draft goes on as this one, of another account.
  onSender(draft: Draft): void;
}

function DraftEditor({
  draft,
  size,
  dark,
  senders,
  ownAddresses,
  onClosed,
  onFormat,
  onSender,
}: DraftEditorProps) {
  const styles = useStyles();
  const plain = draft.plainText;
  // The question before plain text takes the formatting away.
  const [askPlain, setAskPlain] = useState(false);
  const [values, setValues] = useState<Fields>(() => ({
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
  }));
  const [showCc, setShowCc] = useState(draft.cc.length > 0);
  const [showBcc, setShowBcc] = useState(draft.bcc.length > 0);
  // A forward shows the message it forwards. An answer hides the earlier messages, as Outlook.
  const [showQuote, setShowQuote] = useState(draft.kind === 'forward');
  const [saved, setSaved] = useState<{ at: number } | 'failed'>();
  // What keeps the draft from being sent. The provider's reason stays until the user acts.
  const [notice, setNotice] = useState(() =>
    draft.sendError ? `${t('compose.notSent')} ${draft.sendError}` : undefined,
  );
  const [sending, setSending] = useState(false);
  // An answer or forward belongs to the mailbox of its message. A new mail can come from any.
  const choosesSender =
    draft.kind === 'new' &&
    senders.length > 1 &&
    senders.some((account) => account.id === draft.accountId);
  const [changingSender, setChangingSender] = useState(false);
  const senderChoice = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (senderChanged !== draft.id) return;
    senderChanged = undefined;
    senderChoice.current?.focus();
  }, [draft.id]);
  // A question before sending: no subject, or a file mentioned but none attached.
  const [ask, setAsk] = useState<'subject' | 'attachment'>();
  const [attachments, setAttachments] = useState(draft.attachments);
  const [adding, setAdding] = useState<{ key: number; name: string; size: number }[]>([]);
  // Where dragged files go: attached, or pictures into the text.
  const [dropping, setDropping] = useState<'attach' | 'text'>();
  // The menu of a picture, with the sizes to give it.
  const [pictureMenu, setPictureMenu] = useState<{
    position: number;
    natural: PictureSize;
    at: { x: number; y: number };
  }>();
  const [linkEdit, setLinkEdit] = useState<
    LinkTarget & { from: number; to: number; existing: boolean }
  >();
  const fileInput = useRef<HTMLInputElement>(null);
  const pictureInput = useRef<HTMLInputElement>(null);
  // The pictures the text shows, by content ID, as the editor shows them.
  const [pictures] = useState(
    () => new Map(draft.inlineImages.map((image) => [image.contentId, image.dataUrl])),
  );
  // Pictures of pasted HTML, which go to the core once the paste is done.
  const pasted = useRef<{ contentId: string; file: NewFile }[]>([]);
  // What the editor does with files and pasted pictures. Set once the functions exist.
  const handle = useRef<{
    files(files: File[], at?: number): void;
    pastedHTML(html: string): string;
    pasteDone(used: boolean): void;
  }>(undefined);
  const dragDepth = useRef(0);
  const nextKey = useRef(0);

  // What the user wrote, also in refs, so the timers and the closing see the latest.
  const fields = useRef(values);
  const text = useRef(draft.text);
  const dirty = useRef(false);
  // Sent or thrown away: nothing more is saved.
  const closed = useRef(false);
  const timer = useRef<number>(undefined);
  const firstChange = useRef<number>(undefined);
  const queue = useRef<Promise<void>>(Promise.resolve());

  const content = (): DraftContent => ({ ...fields.current, text: text.current });

  const save = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    firstChange.current = undefined;
    if (!dirty.current || closed.current) return;
    dirty.current = false;
    const next = content();
    // One save after the other, so an older one never arrives last.
    queue.current = queue.current.then(() =>
      window.outlo.request('drafts.save', { id: draft.id, content: next }).then(
        () => setSaved({ at: Date.now() }),
        () => {
          dirty.current = true;
          setSaved('failed');
        },
      ),
    );
  };

  const changed = () => {
    dirty.current = true;
    const now = Date.now();
    firstChange.current ??= now;
    window.clearTimeout(timer.current);
    const wait = Math.min(SAVE_PAUSE, Math.max(0, firstChange.current + SAVE_LONGEST - now));
    timer.current = window.setTimeout(save, wait);
  };

  const editor = useEditor({
    extensions: plain
      ? [plainTextKit()]
      : [
          mailTextKit(),
          Picture.configure({
            resolve: (src) => {
              if (!/^cid:/i.test(src)) return undefined;
              const id = src.slice(4);
              return pictures.get(id) ?? pictures.get(decodeURIComponent(id));
            },
            onMenu: (position, natural, at) => setPictureMenu({ position, natural, at }),
          }),
        ],
    content: plain ? plainTextToHtml(draft.text) : draft.text,
    // Answers start in the text, a new mail in the first empty line (To, subject, then text).
    autofocus:
      draft.kind === 'reply' ||
      draft.kind === 'replyAll' ||
      (draft.to.length > 0 && draft.subject !== '')
        ? 'start'
        : false,
    editorProps: {
      attributes: { 'aria-label': t('compose.text'), role: 'textbox' },
      // Pictures in pasted or dropped HTML become pictures of the mail. In plain text, pasted
      // HTML comes as the plain text it would be sent as.
      transformPastedHTML: (html) =>
        plain ? plainTextToHtml(htmlToPlainText(html)) : (handle.current?.pastedHTML(html) ?? html),
      // Files alone: pictures go into the text, other files are attached, as in Outlook.
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        const used = files.length > 0 && !event.clipboardData?.getData('text/plain').trim();
        handle.current?.pasteDone(!used);
        if (used) handle.current?.files(files);
        return used;
      },
      // Dropped files were taken already. Dropped HTML goes on as pasted.
      handleDrop: (_view, event) => {
        const taken = droppedFiles.has(event);
        handle.current?.pasteDone(!taken);
        return taken;
      },
    },
    onUpdate: ({ editor: current }) => {
      text.current = plain ? plainTextOf(current) : textHtml(current);
      changed();
    },
  });

  // On closing, what was not saved yet goes along. A draft nobody wrote in is removed then.
  useEffect(() => {
    keepOpen(draft.id);
    if (dirty.current) changed();
    return () => {
      window.clearTimeout(timer.current);
      if (closed.current) return;
      closeLater(draft.id, dirty.current ? content() : undefined);
    };
    // Runs once per draft. The refs hold what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.id]);

  // Some more than a line shows, as those already on it are left out there.
  const suggestPeople = (query: string) =>
    window.outlo.request('people.suggest', { accountId: draft.accountId, query, limit: 20 });

  const setField = <Key extends keyof Fields>(key: Key, value: Fields[Key]) => {
    fields.current = { ...fields.current, [key]: value };
    setValues(fields.current);
    setNotice(undefined);
    changed();
  };

  // Files are read here and kept by the core until the provider has them. One after the other,
  // so a large file is not held in memory together with all others, and sending waits for them.
  const attach = (files: File[]) => {
    if (files.length === 0 || closed.current) return;
    const tooLarge = files.filter((file) => file.size > MAX_ATTACHMENT_SIZE);
    if (tooLarge.length > 0) {
      setNotice(`${t('compose.tooLarge')} ${tooLarge.map((file) => file.name).join(', ')}`);
    }
    for (const file of files.filter((entry) => entry.size <= MAX_ATTACHMENT_SIZE)) {
      const key = nextKey.current++;
      setAdding((current) => [...current, { key, name: file.name, size: file.size }]);
      queue.current = queue.current
        .then(async () => {
          const content = new Uint8Array(await file.arrayBuffer());
          const list = await window.outlo.request('drafts.attach', {
            id: draft.id,
            files: [{ name: file.name.slice(0, 255), contentType: file.type, content }],
          });
          if (list) setAttachments(list);
        })
        .catch(() => setNotice(t('compose.attachFailed')))
        .finally(() => setAdding((current) => current.filter((entry) => entry.key !== key)));
    }
  };

  // A picture goes to the core after the one before it, and before the text that shows it.
  const keepPicture = (contentId: string, file: NewFile) => {
    queue.current = queue.current
      .then(() => window.outlo.request('drafts.addPicture', { id: draft.id, contentId, file }))
      .then(
        (kept) => {
          if (!kept) setNotice(t('compose.pictureFailed'));
        },
        () => setNotice(t('compose.pictureFailed')),
      );
  };

  // Pictures go into the text where the user put them, or at the cursor. A picture too large
  // to show in the text is attached instead.
  const insertPictures = (files: File[], at?: number) => {
    if (!editor || closed.current || files.length === 0) return;
    if (plain) return attach(files);
    const large = files.filter((file) => file.size > MAX_PICTURE_SIZE);
    if (large.length > 0) {
      attach(large);
      setNotice(`${t('compose.pictureAttached')} ${large.map((file) => file.name).join(', ')}`);
    }
    void (async () => {
      const nodes = [];
      for (const file of files.filter((entry) => entry.size <= MAX_PICTURE_SIZE)) {
        try {
          const { dataUrl, shown } = await readPicture(file);
          const content = new Uint8Array(await file.arrayBuffer());
          const contentId = crypto.randomUUID();
          pictures.set(contentId, dataUrl);
          const name = file.name.slice(0, 255) || 'image';
          keepPicture(contentId, { name, contentType: file.type, content });
          nodes.push({ type: 'image', attrs: { src: `cid:${contentId}`, ...shown } });
        } catch {
          setNotice(t('compose.pictureFailed'));
        }
      }
      if (nodes.length === 0 || editor.isDestroyed || closed.current) return;
      const chain = editor.chain().focus();
      if (at === undefined) chain.insertContent(nodes).run();
      else chain.insertContentAt(Math.min(at, editor.state.doc.content.size), nodes).run();
    })();
  };

  useEffect(() => {
    handle.current = {
      files: (files, at) => {
        attach(files.filter((file) => plain || !isPicture(file)));
        if (!plain) insertPictures(files.filter(isPicture), at);
      },
      // Pictures copied in this draft come back as the same ones. Pictures as data, also those of
      // another draft, become pictures of the mail. Others by "cid:" are not here.
      pastedHTML: (html) => {
        if (!/<img/i.test(html)) return html;
        const page = new DOMParser().parseFromString(html, 'text/html');
        for (const image of page.querySelectorAll('img')) {
          const own = takeOwnSource(image);
          if (own && (!/^cid:/i.test(own) || pictures.has(own.slice(4)))) {
            image.setAttribute('src', own);
          }
          const src = image.getAttribute('src') ?? '';
          if (/^cid:/i.test(src)) {
            if (!pictures.has(src.slice(4))) image.remove();
            continue;
          }
          if (!/^data:/i.test(src)) continue;
          const file = pastedFile(src);
          if (!file) {
            image.remove();
            continue;
          }
          const contentId = crypto.randomUUID();
          pictures.set(contentId, src);
          pasted.current.push({ contentId, file });
          image.setAttribute('src', `cid:${contentId}`);
        }
        return page.body.innerHTML;
      },
      pasteDone: (used) => {
        const waiting = pasted.current.splice(0);
        if (used) waiting.forEach((entry) => keepPicture(entry.contentId, entry.file));
      },
    };
  });

  const removeAttachment = (attachment: DraftAttachment) => {
    setAttachments((current) => current.filter((entry) => entry.id !== attachment.id));
    setNotice(undefined);
    queue.current = queue.current.then(() =>
      window.outlo
        .request('drafts.removeAttachment', { id: draft.id, attachmentId: attachment.id })
        .then(
          (list) => {
            if (list) setAttachments(list);
          },
          () => setNotice(t('compose.attachFailed')),
        ),
    );
  };

  const openAttachment = async (attachment: DraftAttachment, action: 'open' | 'save') => {
    const result = await window.outlo.attachments[action](attachment.id);
    if (result.status === 'blocked') setNotice(t('attachment.blocked'));
    if (result.status === 'failed') setNotice(`${t('attachment.failed')} ${result.message}`);
  };

  // The provider took a file, or refused it.
  useCoreEvents(
    (event) => event.type === 'messages.changed',
    () =>
      void window.outlo.request('drafts.attachments', { id: draft.id }).then(
        (list) => list && setAttachments(list),
        () => undefined,
      ),
  );

  // A link changes as a whole, also when only a part of it is selected.
  const openLink = () => {
    if (!editor || closed.current || plain) return;
    const href = editor.getAttributes('link').href as string | undefined;
    if (href) editor.chain().extendMarkRange('link').run();
    const { from, to } = editor.state.selection;
    setLinkEdit({
      from,
      to,
      text: editor.state.doc.textBetween(from, to, ' '),
      href: href ?? '',
      existing: href !== undefined,
    });
  };

  const insertLink = ({ text: shown, href }: LinkTarget) => {
    const target = linkEdit;
    setLinkEdit(undefined);
    if (!editor || !target) return;
    const chain = editor.chain().focus();
    // The selected text keeps its formatting when only the address is new.
    if (target.from !== target.to && shown === target.text) {
      chain.setTextSelection(target).setLink({ href }).setTextSelection(target.to);
    } else {
      chain.insertContentAt(target, {
        type: 'text',
        text: shown,
        marks: [{ type: 'link', attrs: { href } }],
      });
    }
    // What the user types next is not part of the link.
    chain.unsetMark('link').run();
  };

  const removeLink = () => {
    const target = linkEdit;
    setLinkEdit(undefined);
    if (!editor || !target) return;
    editor.chain().focus().setTextSelection(target).unsetLink().setTextSelection(target.to).run();
  };

  // Writes the draft in the other format, after saving what the editor has. Plain text asks
  // first when it would take formatting away.
  const switchFormat = async (confirmed = false) => {
    if (closed.current) return;
    if (!plain && !confirmed && losesFormatting(text.current, draft.quote)) {
      setAskPlain(true);
      return;
    }
    closed.current = true;
    window.clearTimeout(timer.current);
    const next = content();
    const wasDirty = dirty.current;
    dirty.current = false;
    await queue.current;
    const switched = await window.outlo
      .request('drafts.setFormat', { id: draft.id, plainText: !plain, content: next })
      .catch(() => undefined);
    if (switched && switched.plainText !== plain) {
      onFormat(switched);
      return;
    }
    closed.current = false;
    dirty.current = wasDirty;
    if (switched === undefined) setNotice(t('compose.formatFailed'));
  };

  // Writes the mail from another account. The draft starts again there with what the editor
  // has, so this editor is done and one for the new draft takes over.
  const changeSender = async (accountId: number) => {
    if (closed.current || accountId === draft.accountId) return;
    closed.current = true;
    setChangingSender(true);
    window.clearTimeout(timer.current);
    const wasDirty = dirty.current;
    dirty.current = false;
    await queue.current;
    const moved = await window.outlo
      .request('drafts.setAccount', { id: draft.id, accountId, content: content() })
      .catch(() => null);
    if (moved) {
      senderChanged = moved.id;
      onSender(moved);
      return;
    }
    closed.current = false;
    dirty.current = wasDirty;
    if (wasDirty) changed();
    setChangingSender(false);
    setNotice(t('compose.senderNotChanged'));
  };

  // The ribbon reaches the draft through these, always with what the editor has now.
  const insertSignature = (html: string) =>
    editor
      ?.chain()
      .focus()
      .insertContent(plain ? plainTextToHtml(htmlToPlainText(html)) : html)
      .run();
  const latest = useRef({ insertLink: openLink, insertSignature, switchFormat });
  useEffect(() => {
    latest.current = { insertLink: openLink, insertSignature, switchFormat };
  });
  const [actions] = useState<ComposeActions>(() => ({
    accountId: draft.accountId,
    attachFiles: () => fileInput.current?.click(),
    insertPictures: () => pictureInput.current?.click(),
    insertLink: () => latest.current.insertLink(),
    insertSignature: (html) => latest.current.insertSignature(html),
    plainText: plain,
    switchFormat: () => void latest.current.switchFormat(),
  }));
  useEffect(() => {
    setActiveCompose(actions);
    return () => clearActiveCompose(actions);
  }, [actions]);

  // Files dropped on the draft are attached. Pictures dropped on the text go into it; the
  // editor takes those, so its cursor shows where they go.
  const dragEnter = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    dragDepth.current++;
    setDropping((current) => current ?? 'attach');
  };
  const dragLeave = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDropping(undefined);
  };
  const dragOver = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!inText(event.target)) {
      event.stopPropagation();
      setDropping('attach');
      return;
    }
    const items = [...event.dataTransfer.items];
    const hasPictures = items.some((item) => item.kind === 'file' && PICTURE_TYPES.test(item.type));
    setDropping(hasPictures && !plain ? 'text' : 'attach');
  };
  const drop = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    dragDepth.current = 0;
    setDropping(undefined);
    event.preventDefault();
    const files = [...event.dataTransfer.files];
    if (!inText(event.target) || !editor || plain) {
      event.stopPropagation();
      attach(files);
      return;
    }
    // The editor still sees the drop, so its cursor goes, but leaves it to the draft. Where the
    // drop has no place in the text, the pictures go where the cursor is.
    droppedFiles.add(event.nativeEvent);
    const at = editor.view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
    handle.current?.files(files, at);
  };

  const discard = async () => {
    // Not while the draft is sent or changes its sender: what follows decides about it.
    if (closed.current) return;
    closed.current = true;
    window.clearTimeout(timer.current);
    await queue.current;
    await window.outlo.request('drafts.discard', { id: draft.id });
    onClosed(draft.sourceId);
  };

  // As Outlook, it asks before a message without a subject goes, and before one that mentions
  // a file but has none. The core checks the recipients again and keeps what the editor has in
  // any case.
  const send = async (confirmed: { subject?: boolean; attachment?: boolean } = {}) => {
    // Not twice, and not while the draft changes its sender: then the new draft is the one to
    // send, from its editor, where the user sees who it comes from.
    if (closed.current) return;
    const next = content();
    const everyone = [...next.to, ...next.cc, ...next.bcc];
    if (everyone.length === 0) return setNotice(refusal('noRecipients'));
    if (everyone.some((entry) => !isValidAddress(entry.address))) {
      return setNotice(refusal('invalidAddress'));
    }
    if (attachments.some((entry) => entry.state === 'refused')) {
      return setNotice(refusal('attachmentRefused'));
    }
    if (!confirmed.subject && next.subject.trim() === '') return setAsk('subject');
    const mentions = MENTIONS_ATTACHMENT.test(editor?.getText() ?? '');
    if (!confirmed.attachment && mentions && attachments.length === 0 && adding.length === 0) {
      return setAsk('attachment');
    }
    setNotice(undefined);
    setSending(true);
    closed.current = true;
    window.clearTimeout(timer.current);
    dirty.current = false;
    await queue.current;
    const result = await window.outlo
      .request('drafts.send', { id: draft.id, content: next })
      .catch(() => undefined);
    if (result?.status === 'sending') {
      onClosed(draft.sourceId, { id: draft.id, undoMs: result.undoMs });
      return;
    }
    // Still a draft, which the editor goes on saving.
    closed.current = false;
    if (!result) dirty.current = true;
    setSending(false);
    setNotice(result ? refusal(result.reason) : t('compose.notSent'));
  };

  // Ctrl+Enter sends and Ctrl+K makes a link, as in Outlook, wherever the focus is in the draft.
  // They are taken before the editor sees them: there Ctrl+Enter would break the line.
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const command = commandOf(event, true);
    if (command !== 'send' && command !== 'link') return;
    // A dialog of the draft, like the one for links, has keys of its own.
    if (event.target instanceof Element && event.target.closest('[role="dialog"]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (command === 'link') openLink();
    else if (!sending) void send();
  };

  const time = (at: number) =>
    new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const body = (
    <>
      <EditorContent editor={editor} className={styles.editor} />
      {draft.quote &&
        (showQuote ? (
          <Quote
            html={draft.quote}
            plainText={plain}
            imagesOf={draft.sourceId ?? draft.id}
            dark={dark}
          />
        ) : (
          <Tooltip content={t('compose.showHistory')} relationship="label">
            <Button
              className={styles.history}
              size="small"
              icon={<MoreHorizontalRegular />}
              onClick={() => setShowQuote(true)}
            />
          </Tooltip>
        ))}
    </>
  );

  return (
    <div
      className={mergeClasses(styles.card, size === 'fill' ? styles.fill : styles.fit)}
      data-writing=""
      onKeyDownCapture={keyDown}
      onFocusCapture={() => setActiveCompose(actions)}
      onDragEnterCapture={dragEnter}
      onDragLeaveCapture={dragLeave}
      onDragOverCapture={dragOver}
      onDropCapture={drop}
    >
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          attach([...(event.target.files ?? [])]);
          event.target.value = '';
        }}
      />
      <input
        ref={pictureInput}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp,image/bmp"
        multiple
        hidden
        onChange={(event) => {
          insertPictures([...(event.target.files ?? [])].filter(isPicture));
          event.target.value = '';
        }}
      />
      <div className={styles.actions}>
        <Tooltip content={withKeys(t('compose.send'), 'send')} relationship="description">
          <Button
            appearance="primary"
            icon={<SendRegular />}
            disabled={sending}
            onClick={() => void send()}
          >
            {sending ? t('compose.sending') : t('compose.send')}
          </Button>
        </Tooltip>
        <Button appearance="subtle" icon={<DeleteRegular />} onClick={() => void discard()}>
          {t('compose.discard')}
        </Button>
        <span className={mergeClasses(styles.status, saved === 'failed' && styles.error)}>
          {saved === 'failed'
            ? t('compose.saveFailed')
            : saved
              ? `${t('compose.savedAt')} ${time(saved.at)}`
              : ''}
        </span>
      </div>
      {notice && (
        <MessageBar className={styles.notice} intent="error">
          <MessageBarBody>{notice}</MessageBarBody>
        </MessageBar>
      )}
      <div className={styles.fields}>
        <div className={styles.from}>
          <span className={styles.fromLabel}>{t('compose.from')}</span>
          {choosesSender ? (
            <Dropdown
              ref={senderChoice}
              className={styles.sender}
              appearance="filled-lighter"
              aria-label={t('compose.from')}
              value={draft.from.address}
              button={{
                className: styles.senderButton,
                children: <span className={styles.senderText}>{draft.from.address}</span>,
              }}
              // The list is as wide as its addresses, not as narrow as the pane may be, and
              // opens towards the middle of the window, where there is room for it.
              positioning={{ align: 'end', matchTargetSize: undefined }}
              selectedOptions={[String(draft.accountId)]}
              disabled={sending || changingSender}
              onOptionSelect={(_event, data) => void changeSender(Number(data.optionValue))}
            >
              {senders.map((account) => (
                <Option
                  key={account.id}
                  className={styles.senderOption}
                  value={String(account.id)}
                  text={account.email}
                >
                  {account.email}
                </Option>
              ))}
            </Dropdown>
          ) : ownAddresses ? (
            formatAddress(draft.from, ownAddresses)
          ) : (
            draft.from.address
          )}
        </div>
        <RecipientField
          label={t('compose.to')}
          value={values.to}
          onChange={(value) => setField('to', value)}
          autoFocus={(draft.kind === 'new' || draft.kind === 'forward') && draft.to.length === 0}
          ownAddresses={ownAddresses}
          suggest={suggestPeople}
        >
          {!showCc && (
            <Button
              className={styles.lineButton}
              size="small"
              appearance="transparent"
              onClick={() => setShowCc(true)}
            >
              {t('compose.cc')}
            </Button>
          )}
          {!showBcc && (
            <Button
              className={styles.lineButton}
              size="small"
              appearance="transparent"
              onClick={() => setShowBcc(true)}
            >
              {t('compose.bcc')}
            </Button>
          )}
        </RecipientField>
        {showCc && (
          <RecipientField
            label={t('compose.cc')}
            value={values.cc}
            onChange={(value) => setField('cc', value)}
            ownAddresses={ownAddresses}
            suggest={suggestPeople}
          />
        )}
        {showBcc && (
          <RecipientField
            label={t('compose.bcc')}
            value={values.bcc}
            onChange={(value) => setField('bcc', value)}
            ownAddresses={ownAddresses}
            suggest={suggestPeople}
          />
        )}
        <input
          className={styles.subject}
          placeholder={t('compose.subject')}
          aria-label={t('compose.subject')}
          autoFocus={
            (draft.kind === 'new' || draft.kind === 'forward') &&
            draft.to.length > 0 &&
            draft.subject === ''
          }
          value={values.subject}
          onChange={(event) => setField('subject', event.target.value)}
        />
      </div>
      <DraftAttachments
        attachments={attachments}
        adding={adding}
        onOpen={(attachment, action) => void openAttachment(attachment, action)}
        onRemove={removeAttachment}
      />
      {editor && !plain && <FormatBar editor={editor} className={styles.toolbar} />}
      {plain && (
        <div className={mergeClasses(styles.toolbar, styles.plainNote)}>
          {t('compose.plainText')}
        </div>
      )}
      {size === 'fill' ? (
        <div className={mergeClasses(styles.body, styles.scroll)}>{body}</div>
      ) : (
        <div className={styles.body}>{body}</div>
      )}
      {ask && (
        <Dialog open onOpenChange={(_event, data) => !data.open && setAsk(undefined)}>
          <DialogSurface>
            <DialogBody>
              <DialogTitle>
                {ask === 'subject' ? t('compose.noSubjectTitle') : t('compose.noAttachmentTitle')}
              </DialogTitle>
              <DialogContent>
                {ask === 'subject' ? t('compose.noSubjectText') : t('compose.noAttachmentText')}
              </DialogContent>
              <DialogActions>
                <Button
                  appearance="primary"
                  onClick={() => {
                    setAsk(undefined);
                    // A question answered once is not asked again for this send.
                    void send(
                      ask === 'subject' ? { subject: true } : { subject: true, attachment: true },
                    );
                  }}
                >
                  {t('compose.sendAnyway')}
                </Button>
                <Button onClick={() => setAsk(undefined)}>{t('compose.dontSend')}</Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
      {askPlain && (
        <Dialog open onOpenChange={(_event, data) => !data.open && setAskPlain(false)}>
          <DialogSurface>
            <DialogBody>
              <DialogTitle>{t('compose.toPlainTitle')}</DialogTitle>
              <DialogContent>{t('compose.toPlainText')}</DialogContent>
              <DialogActions>
                <Button
                  appearance="primary"
                  onClick={() => {
                    setAskPlain(false);
                    void switchFormat(true);
                  }}
                >
                  {t('compose.toPlainConfirm')}
                </Button>
                <Button onClick={() => setAskPlain(false)}>{t('action.cancel')}</Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
      {pictureMenu && (
        <PictureMenu
          at={pictureMenu.at}
          natural={pictureMenu.natural}
          onClose={() => setPictureMenu(undefined)}
          onSize={(width) => {
            const { position, natural } = pictureMenu;
            setPictureMenu(undefined);
            editor
              ?.chain()
              .focus()
              .setNodeSelection(position)
              .updateAttributes('image', {
                width: String(width),
                height: String(Math.round((width * natural.height) / natural.width)),
              })
              .setNodeSelection(position)
              .run();
          }}
        />
      )}
      {linkEdit && (
        <LinkDialog
          initial={linkEdit}
          onInsert={insertLink}
          onRemove={linkEdit.existing ? removeLink : undefined}
          onCancel={() => setLinkEdit(undefined)}
        />
      )}
      {dropping === 'attach' && <div className={styles.drop}>{t('compose.dropFiles')}</div>}
      {dropping === 'text' && <div className={styles.dropText} />}
    </div>
  );
}

// The earlier message below an answer or forward. It comes from mail, so it is shown like
// mail: cleaned, in a frame that can run nothing. Its pictures belong to the message it quotes,
// or, in a draft written elsewhere, to the draft itself.
function Quote({
  html,
  plainText,
  imagesOf,
  dark,
}: {
  html: string;
  plainText: boolean;
  imagesOf: number;
  dark: boolean;
}) {
  const styles = useStyles();
  const [inlineImages, setInlineImages] = useState<InlineImage[]>([]);
  useEffect(() => {
    void window.outlo
      .request('messages.get', { id: imagesOf })
      .then((message) => message && setInlineImages(message.inlineImages));
  }, [imagesOf]);
  const theme = dark ? darkTheme : lightTheme;
  const prepared = useMemo(
    () =>
      prepareMail(
        { contentType: plainText ? 'text' : 'html', content: html },
        {
          inlineImages,
          remoteImages: null,
          textColor: theme.colorNeutralForeground1,
          linkColor: theme.colorBrandForegroundLink,
          backgroundColor: theme.colorNeutralBackground1,
          dark,
        },
      ),
    [html, plainText, inlineImages, theme, dark],
  );
  return (
    <div className={styles.quote}>
      <MessageBody page={prepared.page} fit />
    </div>
  );
}
