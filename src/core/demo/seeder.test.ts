import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database';
import { MailStore } from '../mail/store';
import { createDemoBody } from './body';
import {
  categorizeDemoMail,
  DEMO_CATEGORIES,
  demoCategoriesOf,
  DemoSeeder,
  type DemoOptions,
} from './seeder';

const OPTIONS: DemoOptions = {
  now: Date.UTC(2026, 10, 27, 12),
  largeFolderSize: 600,
  otherFolderSize: 100,
  batchSize: 250,
};

function seed(options: DemoOptions = OPTIONS) {
  const store = new MailStore(openDatabase(':memory:'));
  const seeder = new DemoSeeder(store, options);
  seeder.seedStructure();
  let batches = 0;
  while (seeder.seedNextBatch()) batches++;
  return { store, batches };
}

describe('DemoSeeder', () => {
  it('creates three accounts, each with the standard folders', () => {
    const { store } = seed();
    const accounts = store.listAccounts();
    expect(accounts).toHaveLength(3);
    expect(accounts.every((account) => account.provider === 'demo')).toBe(true);
    for (const account of accounts) {
      const roles = store
        .listFolders()
        .filter((folder) => folder.accountId === account.id)
        .map((folder) => folder.role);
      expect(roles).toEqual(
        expect.arrayContaining(['inbox', 'drafts', 'sent', 'deleted', 'junk', 'archive']),
      );
    }
  });

  it('nests folders below their parent', () => {
    const { store } = seed();
    const folders = store.listFolders();
    const projects = folders.find((folder) => folder.name === 'Projects')!;
    const child = folders.find((folder) => folder.name === 'Website relaunch')!;
    expect(child.parentId).toBe(projects.id);
    expect(child.accountId).toBe(projects.accountId);
  });

  it('fills the big inbox with exactly the requested number of messages', () => {
    const { store } = seed();
    const firstAccount = store.listAccounts()[0]!;
    const inbox = store
      .listFolders()
      .find((folder) => folder.accountId === firstAccount.id && folder.role === 'inbox')!;
    expect(inbox.totalCount).toBe(600);
    expect(store.listMessages(inbox.id, 'all', 0, 1).total).toBe(600);
  });

  it('keeps the folder counters equal to the real numbers', () => {
    const { store } = seed();
    for (const folder of store.listFolders()) {
      const page = store.listMessages(folder.id, 'all', 0, 500);
      expect(page.total).toBe(folder.totalCount);
      if (page.total <= 500) {
        const unread = page.messages.filter((message) => !message.isRead).length;
        expect(unread).toBe(folder.unreadCount);
      }
    }
  });

  it('works in batches of the given size', () => {
    const { store, batches } = seed();
    const total = store.listFolders().reduce((sum, folder) => sum + folder.totalCount, 0);
    expect(batches).toBe(Math.ceil(total / OPTIONS.batchSize));
  });

  it('creates messages in the past, newest first, with plausible content', () => {
    const { store } = seed();
    const inbox = store.listFolders().find((folder) => folder.role === 'inbox')!;
    const messages = store.listMessages(inbox.id, 'all', 0, 500).messages;
    expect(messages[0]!.receivedAt).toBeLessThan(OPTIONS.now);
    for (const message of messages) {
      expect(message.subject).not.toBe('');
      expect(message.preview).not.toBe('');
      expect(message.from.address).toMatch(/@[a-z-]+\.example$/);
      expect(message.to.length).toBeGreaterThan(0);
    }
    expect(messages.some((message) => !message.isRead)).toBe(true);
    expect(messages.some((message) => !message.isFocused)).toBe(true);
  });

  it('writes outgoing mail from the owner of the account', () => {
    const { store } = seed();
    const account = store.listAccounts()[0]!;
    const sent = store
      .listFolders()
      .find((folder) => folder.accountId === account.id && folder.role === 'sent')!;
    const messages = store.listMessages(sent.id, 'all', 0, 50).messages;
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.every((message) => message.from.address === account.email)).toBe(true);
  });

  it('produces the same data on every run', () => {
    const subjects = () => {
      const { store } = seed();
      const inbox = store.listFolders().find((folder) => folder.role === 'inbox')!;
      return store.listMessages(inbox.id, 'all', 0, 100).messages.map((entry) => entry.subject);
    };
    expect(subjects()).toEqual(subjects());
  });

  it('makes the data searchable', () => {
    const { store } = seed();
    expect(store.search('report', 5).length).toBeGreaterThan(0);
  });
});

describe('categories of the demo', () => {
  const { store } = seed();
  const folders = store.listFolders();
  const all = folders.flatMap((folder) =>
    store
      .listMessages(folder.id, 'all', 0, 1000)
      .messages.map((message) => ({ ...message, role: folder.role })),
  );

  it('files a good part of the mail, also among the newest, with categories of the demo', () => {
    const names = new Set(DEMO_CATEGORIES.map((entry) => entry.name));
    const tagged = all.filter((message) => message.categories.length > 0);
    expect(tagged.length / all.length).toBeGreaterThan(0.1);
    expect(tagged.every((message) => message.categories.every((name) => names.has(name)))).toBe(
      true,
    );
    const inbox = folders.find((folder) => folder.role === 'inbox')!;
    const newest = store.listMessages(inbox.id, 'all', 0, 30).messages;
    expect(newest.filter((message) => message.categories.length > 0).length).toBeGreaterThan(3);
    // Junk and drafts are not filed.
    expect(
      all.some(
        (message) => (message.role === 'junk' || message.isDraft) && message.categories.length > 0,
      ),
    ).toBe(false);
  });

  it('files by subject and importance', () => {
    const base = { receivedAt: 0, importance: 'normal' as const, isDraft: false, role: null };
    const family = Array.from({ length: 200 }, (_, index) =>
      demoCategoriesOf({
        ...base,
        subject: 'RE: Can you pick up the kids?',
        receivedAt: index * 1000,
      }),
    );
    const share = family.filter((names) => names[0] === 'Family').length / family.length;
    expect(share).toBeGreaterThan(0.45);
    expect(share).toBeLessThan(0.75);
    expect(
      demoCategoriesOf({ ...base, subject: 'Your monthly bill', importance: 'high' }),
    ).toContain('Important');
    expect(demoCategoriesOf({ ...base, subject: 'Concert tickets', role: 'junk' })).toEqual([]);
  });

  it('gives an older demo the same categories as a new one', () => {
    const before = new Map(all.map((message) => [message.id, message.categories]));
    store.writeCategories(all.map((message) => ({ id: message.id, names: [] })));
    expect(store.listDemoMessagesWithoutCategories()).toHaveLength(all.length);
    expect(categorizeDemoMail(store).length).toBeGreaterThan(0);
    for (const message of all) {
      expect(store.getMessage(message.id)!.categories).toEqual(before.get(message.id));
    }
  });
});

describe('createDemoBody', () => {
  const { store } = seed();
  const inbox = store.listFolders().find((folder) => folder.role === 'inbox')!;
  const messages = store.listMessages(inbox.id, 'all', 0, 500).messages;

  it('writes a short HTML letter that greets the recipient and is signed by the sender', () => {
    const message = messages[0]!;
    const { body } = createDemoBody(message);
    expect(body.contentType).toBe('html');
    expect(body.content).toContain('<p>Hi Alex,</p>');
    expect(body.content).toContain(message.from.name.replace('&', '&amp;'));
  });

  it('gives the same body every time a message is opened', () => {
    expect(createDemoBody(messages[1]!)).toEqual(createDemoBody(messages[1]!));
  });

  it('adds attachments exactly when the message is marked as having some', () => {
    const withFiles = messages.find((message) => message.hasAttachments)!;
    const without = messages.find((message) => !message.hasAttachments)!;
    const files = (message: (typeof messages)[number]) =>
      createDemoBody(message).attachments.filter((attachment) => !attachment.isInline);
    expect(files(withFiles).length).toBeGreaterThan(0);
    expect(files(without)).toEqual([]);
  });

  // Checks the parts of a PNG file and returns its size and the unpacked rows.
  function readPng(bytes: Uint8Array) {
    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunks: { type: string; data: Uint8Array }[] = [];
    for (let at = 8; at < bytes.length;) {
      const length = view.getUint32(at);
      const type = Buffer.from(bytes.subarray(at + 4, at + 8)).toString('latin1');
      const data = bytes.subarray(at + 8, at + 8 + length);
      const crc = view.getUint32(at + 8 + length);
      expect(crc).toBe(zlibCrc(bytes.subarray(at + 4, at + 8 + length)));
      chunks.push({ type, data });
      at += 12 + length;
    }
    expect(chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    const header = new DataView(chunks[0]!.data.buffer, chunks[0]!.data.byteOffset);
    const width = header.getUint32(0);
    const height = header.getUint32(4);
    expect([...chunks[0]!.data.subarray(8)]).toEqual([8, 2, 0, 0, 0]);
    expect(inflateSync(chunks[1]!.data).length).toBe(height * (1 + width * 3));
    return { width, height };
  }

  function zlibCrc(bytes: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  it('shows pictures in mail about photos, reports and designs, and banners on newsletters', () => {
    const base = messages[0]!;
    const of = (subject: string, from = base.from) =>
      createDemoBody({ ...base, subject, from, isDraft: false });

    const photos = of('Photos from the weekend');
    const pictures = photos.attachments.filter((attachment) => attachment.isInline);
    expect(pictures).toHaveLength(2);
    for (const picture of pictures) {
      expect(picture).toMatchObject({
        contentType: 'image/png',
        size: picture.content!.byteLength,
      });
      expect(readPng(picture.content!)).toEqual({ width: 600, height: 360 });
      // Shown where the text refers to it, half as wide, as there are two.
      expect(photos.body.content).toContain(`src="cid:${picture.contentId!}"`);
    }
    expect(photos.body.content).toContain('width="300"');
    expect(photos.body.content.indexOf('Hi Alex')).toBeLessThan(
      photos.body.content.indexOf('<img'),
    );
    expect(new Set(pictures.map((picture) => picture.contentId)).size).toBe(2);

    const chart = of('Quarterly report draft').attachments[0]!;
    expect(readPng(chart.content!)).toEqual({ width: 600, height: 320 });
    expect(readPng(of('Design review results').attachments[0]!.content!).width).toBe(600);

    // A newsletter starts with its banner.
    const letter = of('Your monthly digest', {
      name: 'Quillon Weekly',
      address: 'weekly@quillon.example',
    });
    expect(letter.body.content.startsWith('<p><img src="cid:')).toBe(true);
    expect(readPng(letter.attachments[0]!.content!)).toEqual({ width: 600, height: 150 });

    // Answers, drafts and other mail have none.
    const none = (body: ReturnType<typeof createDemoBody>) =>
      body.attachments.filter((attachment) => attachment.isInline);
    expect(none(of('RE: Photos from the weekend'))).toEqual([]);
    expect(
      none(createDemoBody({ ...base, subject: 'Photos from the weekend', isDraft: true })),
    ).toEqual([]);
    expect(none(of('Dinner on Saturday?'))).toEqual([]);
    expect(
      none(
        of('Your parcel is on its way', {
          name: 'Larchmont Parcel',
          address: 'tracking@larchmont.example',
        }),
      ),
    ).toEqual([]);
  });

  it('paints the same pictures every time, quickly', () => {
    const message = { ...messages[0]!, subject: 'Greetings from the coast', isDraft: false };
    const started = performance.now();
    const first = createDemoBody(message);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(createDemoBody(message)).toEqual(first);
    const other = createDemoBody({ ...message, id: message.id + 1 });
    expect(other.attachments[0]!.content).not.toEqual(first.attachments[0]!.content);
  });

  it('escapes names that contain HTML characters', () => {
    const message = { ...messages[0]!, from: { name: 'Harbor & <Finch>', address: 'x@y.example' } };
    const { body } = createDemoBody(message);
    expect(body.content).toContain('Harbor &amp; &lt;Finch&gt;');
    expect(body.content).not.toContain('<Finch>');
  });
});
