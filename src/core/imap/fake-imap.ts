import { Readable } from 'node:stream';
import type { MessageStructureObject } from 'imapflow';

// A mail server for tests, and a stand-in for the connection of the IMAP library to it. It
// knows what the sync uses, and answers as the library does.

// A part of a message: text, a file, or a group of parts.
export interface FakePart {
  type: string;
  content?: string | Buffer;
  children?: FakePart[];
  disposition?: 'attachment' | 'inline';
  filename?: string;
  // The Content-ID, with its angle brackets.
  id?: string;
}

interface Person {
  name: string;
  address: string;
}

export interface FakeMessageInput {
  subject?: string;
  from?: Person;
  to?: Person[];
  cc?: Person[];
  messageId?: string;
  references?: string;
  inReplyTo?: string;
  flags?: string[];
  body?: FakePart;
}

export interface FakeMessage extends Required<Omit<FakeMessageInput, 'flags' | 'body'>> {
  uid: number;
  flags: Set<string>;
  date: Date;
  modseq: bigint;
  body: FakePart;
  // What the app stored there, as it sent it.
  raw?: Buffer;
}

interface FakeMailbox {
  path: string;
  specialUse?: string;
  uidValidity: bigint;
  uidNext: number;
  modseq: bigint;
  messages: FakeMessage[];
}

interface Selected {
  path: string;
  uidValidity: bigint;
  uidNext: number;
  exists: number;
  highestModseq?: bigint;
  noModseq?: boolean;
  permanentFlags: Set<string>;
}

type Handler = (event: { path: string }) => void;

export class AuthenticationFailure extends Error {
  authenticationFailed = true;
}

function refusal(text: string): Error {
  return Object.assign(new Error(text), { responseStatus: 'NO' });
}

const header = (raw: string, name: string) =>
  new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(raw.replace(/\r\n[ \t]+/g, ' '))?.[1]?.trim() ?? '';

function people(value: string): Person[] {
  return value
    .split(',')
    .map((entry) => /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(entry) ?? [null, '', entry.trim()])
    .filter((match) => match[2])
    .map((match) => ({ name: match[1] ?? '', address: match[2]! }));
}

function structureOf(part: FakePart, path: number[]): MessageStructureObject {
  const node: MessageStructureObject = { type: part.type };
  if (path.length > 0) node.part = path.join('.');
  if (part.children) {
    node.childNodes = part.children.map((child, index) => structureOf(child, [...path, index + 1]));
    return node;
  }
  const length = Buffer.byteLength(part.content ?? '');
  const isText = part.type.startsWith('text/');
  node.encoding = isText ? '7bit' : 'base64';
  // Base64 on its way: four characters for three bytes, in lines of 76 with a line break.
  const base64 = Math.ceil(length / 3) * 4;
  node.size = isText ? length : base64 + Math.ceil(base64 / 76) * 2;
  if (part.disposition) {
    node.disposition = part.disposition;
    if (part.filename) node.dispositionParameters = { filename: part.filename };
  } else if (part.filename) {
    node.parameters = { name: part.filename };
  }
  if (part.id) node.id = part.id;
  return node;
}

function partOf(root: FakePart, number: string): FakePart | undefined {
  if (!root.children) return number === '1' ? root : undefined;
  let node: FakePart | undefined = root;
  for (const index of number.split('.')) node = node?.children?.[Number(index) - 1];
  return node;
}

export class FakeImap {
  readonly mailboxes = new Map<string, FakeMailbox>();
  // Whether the server counts the changes of a folder (CONDSTORE), and whether it tells the
  // IDs of messages that were stored or moved (UIDPLUS).
  countsChanges = true;
  tellsIds = true;
  // Whether a folder keeps keywords, which is where the categories of a message go.
  keepsKeywords = true;
  password = 'secret';
  // The commands the app sent, like "fetch INBOX 1:*".
  readonly commands: string[] = [];
  readonly connections: FakeImapFlow[] = [];
  // A test makes a command fail by returning an error for it here.
  fail: ((command: string) => Error | undefined) | undefined;
  private counter = 1n;

  constructor() {
    this.addMailbox('INBOX');
    this.addMailbox('Sent', '\\Sent');
    this.addMailbox('Drafts', '\\Drafts');
    this.addMailbox('Trash', '\\Trash');
  }

  addMailbox(path: string, specialUse?: string): void {
    const uidValidity = BigInt(100 + this.mailboxes.size);
    this.mailboxes.set(path, {
      path,
      specialUse,
      uidValidity,
      uidNext: 1,
      modseq: this.counter,
      messages: [],
    });
  }

  box(path: string): FakeMailbox {
    const found = this.mailboxes.get(path);
    if (!found) throw refusal(`Mailbox does not exist: ${path}`);
    return found;
  }

  private touch(box: FakeMailbox): bigint {
    box.modseq = ++this.counter;
    return box.modseq;
  }

  add(path: string, input: FakeMessageInput = {}, raw?: Buffer): number {
    const box = this.box(path);
    const uid = box.uidNext++;
    box.messages.push({
      uid,
      subject: input.subject ?? 'Hello',
      from: input.from ?? { name: 'Ann', address: 'ann@x.example' },
      to: input.to ?? [{ name: 'Me', address: 'me@imap.example' }],
      cc: input.cc ?? [],
      messageId: input.messageId ?? `<m${uid}.${box.path}@x.example>`,
      references: input.references ?? '',
      inReplyTo: input.inReplyTo ?? '',
      flags: new Set(input.flags ?? []),
      date: new Date(Date.UTC(2026, 10, 27, 10, 0, uid)),
      modseq: this.touch(box),
      body: input.body ?? { type: 'text/plain', content: 'Hello there' },
      raw,
    });
    return uid;
  }

  remove(path: string, uid: number): void {
    const box = this.box(path);
    box.messages = box.messages.filter((entry) => entry.uid !== uid);
    this.touch(box);
  }

  setFlags(path: string, uid: number, flags: string[]): void {
    const box = this.box(path);
    const found = box.messages.find((entry) => entry.uid === uid);
    if (!found) return;
    found.flags = new Set(flags);
    found.modseq = this.touch(box);
  }

  messages(path: string): FakeMessage[] {
    return this.box(path).messages;
  }

  // What the server says by itself to the connections that have this folder open.
  push(path: string, event: 'exists' | 'expunge' | 'flags'): void {
    for (const connection of this.connections) connection.pushed(path, event);
  }

  count(prefix: string): number {
    return this.commands.filter((command) => command.startsWith(prefix)).length;
  }

  run(command: string): void {
    this.commands.push(command);
    const error = this.fail?.(command);
    if (error) throw error;
  }
}

let server: FakeImap | undefined;

// The server the next connections reach.
export function useFakeImap(fake: FakeImap): void {
  server = fake;
}

export class FakeImapFlow {
  usable = false;
  mailbox: Selected | false = false;
  private readonly server: FakeImap;
  private readonly handlers = new Map<string, Handler[]>();

  constructor(readonly options: { auth: { user: string; pass: string } }) {
    if (!server) throw new Error('No fake mail server is set up');
    this.server = server;
    this.server.connections.push(this);
  }

  on(event: string, handler: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    return this;
  }

  pushed(path: string, event: string): void {
    if (!this.usable || !this.mailbox || this.mailbox.path !== path) return;
    this.select(path);
    for (const handler of this.handlers.get(event) ?? []) handler({ path });
  }

  async connect(): Promise<void> {
    this.server.run('connect');
    if (this.options.auth.pass !== this.server.password) {
      throw new AuthenticationFailure('Invalid credentials');
    }
    this.usable = true;
  }

  close(): void {
    this.usable = false;
    this.mailbox = false;
  }

  async logout(): Promise<void> {
    this.close();
  }

  private select(path: string): FakeMailbox {
    const box = this.server.box(path);
    this.mailbox = {
      path,
      uidValidity: box.uidValidity,
      uidNext: box.uidNext,
      exists: box.messages.length,
      permanentFlags: new Set([
        '\\Seen',
        '\\Flagged',
        ...(this.server.keepsKeywords ? ['\\*'] : []),
      ]),
      ...(this.server.countsChanges ? { highestModseq: box.modseq } : { noModseq: true }),
    };
    return box;
  }

  private current(): FakeMailbox {
    if (!this.mailbox) throw new Error('No mailbox is open');
    return this.server.box(this.mailbox.path);
  }

  private find(uid: string | number): FakeMessage | undefined {
    return this.current().messages.find((entry) => entry.uid === Number(uid));
  }

  // A change of flags, a move or a removal that fails: the library answers false and throws
  // nothing, whether the server refused the command or the connection broke meanwhile.
  private sent(command: string): boolean {
    try {
      this.server.run(command);
      return true;
    } catch (error) {
      if ((error as { responseStatus?: unknown }).responseStatus === undefined) this.close();
      return false;
    }
  }

  async noop(): Promise<void> {
    this.server.run('noop');
    if (this.mailbox) this.select(this.mailbox.path);
  }

  async list() {
    this.server.run('list');
    return [...this.server.mailboxes.values()].map((box) => ({
      path: box.path,
      name: box.path.split('/').pop()!,
      parentPath: box.path.includes('/') ? box.path.slice(0, box.path.lastIndexOf('/')) : '',
      delimiter: '/',
      flags: new Set<string>(),
      specialUse: box.specialUse,
      status: {
        messages: box.messages.length,
        unseen: box.messages.filter((entry) => !entry.flags.has('\\Seen')).length,
      },
    }));
  }

  // A folder that is open stays as the connection knows it, as with the real library.
  async getMailboxLock(path: string) {
    if (!this.mailbox || this.mailbox.path !== path) {
      this.server.run(`select ${path}`);
      this.select(path);
    }
    return { path, release() {} };
  }

  async mailboxOpen(path: string) {
    this.server.run(`select ${path}`);
    this.select(path);
    return this.mailbox;
  }

  // A search the server refuses answers false, one on a closed connection answers nothing.
  async search(query: {
    all?: boolean;
    header?: Record<string, string>;
  }): Promise<number[] | false | undefined> {
    if (!this.mailbox) return undefined;
    const box = this.current();
    const wanted = query.header?.['message-id'];
    try {
      this.server.run(`search ${box.path} ${wanted ? 'message-id' : 'all'}`);
    } catch (error) {
      if ((error as { responseStatus?: unknown }).responseStatus !== undefined) return false;
      this.close();
      throw error;
    }
    return box.messages
      .filter((entry) => wanted === undefined || entry.messageId.includes(wanted))
      .map((entry) => entry.uid);
  }

  private entry(found: FakeMessage, query: Record<string, unknown>) {
    const out: Record<string, unknown> = { uid: found.uid, flags: new Set(found.flags) };
    if (this.server.countsChanges) out.modseq = found.modseq;
    if (query.envelope) {
      out.envelope = {
        date: found.date,
        subject: found.subject,
        from: [found.from],
        to: found.to,
        cc: found.cc,
        messageId: found.messageId,
        inReplyTo: found.inReplyTo || undefined,
      };
    }
    if (query.internalDate) out.internalDate = found.date;
    if (query.bodyStructure) out.bodyStructure = structureOf(found.body, []);
    if (query.headers) {
      const lines = [
        found.references && `References: ${found.references}`,
        found.inReplyTo && `In-Reply-To: ${found.inReplyTo}`,
      ].filter(Boolean);
      out.headers = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`);
    }
    return out;
  }

  async fetchAll(
    range: string | number[],
    query: Record<string, unknown>,
    options: { changedSince?: bigint } = {},
  ) {
    const box = this.current();
    const since = options.changedSince;
    const what = query.envelope ? 'headers' : 'flags';
    const shown = Array.isArray(range) ? `${range.length} messages` : range;
    this.server.run(`fetch ${box.path} ${what} ${shown}${since === undefined ? '' : ' changed'}`);
    let wanted = box.messages;
    if (Array.isArray(range)) {
      wanted = wanted.filter((entry) => range.includes(entry.uid));
    } else if (range !== '1:*') {
      const from = Number(range.split(':')[0]);
      const last = wanted[wanted.length - 1];
      // The last message always answers a range that ends with "*".
      wanted = wanted.filter((entry) => entry.uid >= from || entry === last);
    }
    if (since !== undefined) wanted = wanted.filter((entry) => entry.modseq > since);
    return wanted.map((entry) => this.entry(entry, query));
  }

  async fetchOne(uid: string, query: Record<string, unknown>) {
    this.server.run(`fetch one ${this.current().path}`);
    const found = this.find(uid);
    return found ? this.entry(found, query) : false;
  }

  async download(uid: string, part: string) {
    this.server.run(`download ${this.current().path} ${part}`);
    const found = this.find(uid);
    const content = found && partOf(found.body, part)?.content;
    if (content === undefined) return {};
    return { meta: {}, content: Readable.from([Buffer.from(content)]) };
  }

  async downloadMany(uid: string, parts: string[]) {
    const found = this.find(uid);
    const result: Record<string, { meta: object; content: Buffer | null }> = {};
    for (const part of parts) {
      this.server.run(`download ${this.current().path} ${part}`);
      const content = found && partOf(found.body, part)?.content;
      result[part] = { meta: {}, content: content === undefined ? null : Buffer.from(content) };
    }
    return result;
  }

  private store(uid: string, change: (flags: Set<string>) => void, flags: string[]): boolean {
    const box = this.current();
    if (!this.sent(`flags ${box.path} ${uid} ${flags.join(' ')}`)) return false;
    // A server takes a change of a message that is gone, and changes nothing.
    const found = this.find(uid);
    if (!found) return true;
    change(found.flags);
    // A folder that keeps no keywords forgets them at once.
    if (!this.server.keepsKeywords) {
      for (const flag of found.flags) if (!flag.startsWith('\\')) found.flags.delete(flag);
    }
    this.server.setFlags(box.path, found.uid, [...found.flags]);
    return true;
  }

  async messageFlagsAdd(uid: string, flags: string[]): Promise<boolean> {
    return this.store(uid, (set) => flags.forEach((flag) => set.add(flag)), flags);
  }

  async messageFlagsRemove(uid: string, flags: string[]): Promise<boolean> {
    return this.store(uid, (set) => flags.forEach((flag) => set.delete(flag)), flags);
  }

  async messageMove(uid: string, destination: string) {
    const box = this.current();
    if (!this.sent(`move ${box.path} ${uid} ${destination}`)) return false;
    if (!this.server.mailboxes.has(destination)) return false;
    const target = this.server.box(destination);
    const found = this.find(uid);
    if (!found) return { path: box.path, destination };
    this.server.remove(box.path, found.uid);
    const newUid = this.server.add(destination, { ...found, flags: [...found.flags] }, found.raw);
    const ids = { uidValidity: target.uidValidity, uidMap: new Map([[found.uid, newUid]]) };
    return { path: box.path, destination, ...(this.server.tellsIds ? ids : {}) };
  }

  async messageDelete(uid: string): Promise<boolean> {
    const box = this.current();
    if (!this.sent(`delete ${box.path} ${uid}`)) return false;
    if (!this.find(uid)) return true;
    this.server.remove(box.path, Number(uid));
    return true;
  }

  async append(path: string, content: Buffer, flags: string[] = []) {
    this.server.run(`append ${path}`);
    const box = this.server.box(path);
    const end = content.indexOf('\r\n\r\n');
    const head = content.subarray(0, end === -1 ? content.length : end).toString('latin1');
    const uid = this.server.add(
      path,
      {
        subject: header(head, 'Subject'),
        from: people(header(head, 'From'))[0],
        to: people(header(head, 'To')),
        cc: people(header(head, 'Cc')),
        messageId: header(head, 'Message-ID'),
        references: header(head, 'References'),
        inReplyTo: header(head, 'In-Reply-To'),
        flags,
      },
      Buffer.from(content),
    );
    const ids = { uid, uidValidity: box.uidValidity };
    return { destination: path, ...(this.server.tellsIds ? ids : {}) };
  }
}
