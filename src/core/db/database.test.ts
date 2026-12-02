import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase, transaction } from './database';
import { MIGRATIONS } from './schema';

const version = (db: DatabaseSync) =>
  (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

const tables = (db: DatabaseSync) =>
  db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);

describe('migrate', () => {
  it('applies every migration to a new database and records the version', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, ['CREATE TABLE a (x)', 'CREATE TABLE b (y)']);
    expect(version(db)).toBe(2);
    expect(tables(db)).toEqual(['a', 'b']);
  });

  it('applies only the migrations that are missing', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, ['CREATE TABLE a (x)']);
    db.exec('INSERT INTO a VALUES (1)');
    migrate(db, ['CREATE TABLE a (x)', 'ALTER TABLE a ADD COLUMN y']);
    expect(version(db)).toBe(2);
    expect(db.prepare('SELECT * FROM a').all()).toEqual([{ x: 1, y: null }]);
  });

  it('does nothing when the database is up to date', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, ['CREATE TABLE a (x)']);
    expect(() => migrate(db, ['CREATE TABLE a (x)'])).not.toThrow();
    expect(version(db)).toBe(1);
  });

  it('rolls a failing migration back completely and keeps the earlier ones', () => {
    const db = new DatabaseSync(':memory:');
    expect(() =>
      migrate(db, ['CREATE TABLE a (x)', 'CREATE TABLE b (y); CREATE TABLE b (again)']),
    ).toThrow();
    expect(version(db)).toBe(1);
    expect(tables(db)).toEqual(['a']);
  });

  it('refuses a database that a newer version of the app has written', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 5');
    expect(() => migrate(db, ['CREATE TABLE a (x)'])).toThrow(/only knows version 1/);
  });
});

describe('transaction', () => {
  it('keeps the changes when the function returns', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE a (x)');
    expect(transaction(db, () => db.prepare('INSERT INTO a VALUES (1)').run().changes)).toBe(1);
    expect(db.prepare('SELECT count(*) AS n FROM a').get()).toEqual({ n: 1 });
  });

  it('drops the changes when the function throws', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE a (x)');
    expect(() =>
      transaction(db, () => {
        db.exec('INSERT INTO a VALUES (1)');
        throw new Error('stop');
      }),
    ).toThrow('stop');
    expect(db.prepare('SELECT count(*) AS n FROM a').get()).toEqual({ n: 0 });
  });
});

describe('openDatabase', () => {
  let directory: string | undefined;
  afterEach(() => directory && rmSync(directory, { recursive: true, force: true }));

  it('creates the schema, uses WAL mode and enforces foreign keys', () => {
    directory = mkdtempSync(join(tmpdir(), 'outlo-test-'));
    const db = openDatabase(join(directory, 'test.db'));
    expect(version(db)).toBe(MIGRATIONS.length);
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(tables(db)).toEqual(
      expect.arrayContaining(['accounts', 'folders', 'messages', 'message_bodies', 'settings']),
    );
    expect(() =>
      db.exec("INSERT INTO folders (account_id, name) VALUES (999, 'orphan')"),
    ).toThrow();
    db.close();
  });

  it('opens an existing database again without losing data', () => {
    directory = mkdtempSync(join(tmpdir(), 'outlo-test-'));
    const path = join(directory, 'test.db');
    const first = openDatabase(path);
    first.exec("INSERT INTO settings VALUES ('theme', 'dark')");
    first.close();
    const second = openDatabase(path);
    expect(second.prepare('SELECT value FROM settings').get()).toEqual({ value: 'dark' });
    second.close();
  });
});

describe('schema', () => {
  it('upgrades a version 1 database and keeps its data', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(
      "INSERT INTO accounts (provider, email, display_name) VALUES ('demo', 'a@b.example', 'A')",
    );
    migrate(db);
    expect(version(db)).toBe(MIGRATIONS.length);
    expect(db.prepare('SELECT email, remote_id FROM accounts').all()).toEqual([
      { email: 'a@b.example', remote_id: null },
    ]);
  });

  it('upgrades a version 2 database: sync state, and message IDs unique per account', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, 2));
    db.exec(`
      INSERT INTO accounts (id, provider, email, display_name) VALUES (1, 'demo', 'a', 'A');
      INSERT INTO folders (id, account_id, name) VALUES (1, 1, 'One'), (2, 1, 'Two');
      INSERT INTO messages (account_id, folder_id, received_at) VALUES (1, 1, 5);
    `);
    migrate(db);
    expect(
      db.prepare('SELECT sync_link, sync_pending, sync_round FROM folders WHERE id = 1').get(),
    ).toEqual({ sync_link: null, sync_pending: 1, sync_round: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM messages WHERE sync_round = 0').get()).toEqual({
      n: 1,
    });

    const insert = (folder: number) =>
      db.exec(
        `INSERT INTO messages (account_id, folder_id, remote_id, received_at) VALUES (1, ${folder}, 'x', 1)`,
      );
    insert(1);
    expect(() => insert(2)).toThrow();
  });

  it('upgrades a version 3 database and removes stored pictures with their message', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, MIGRATIONS.slice(0, 3));
    db.exec(`
      INSERT INTO accounts (id, provider, email, display_name) VALUES (1, 'demo', 'a', 'A');
      INSERT INTO folders (id, account_id, name) VALUES (1, 1, 'One');
      INSERT INTO messages (id, account_id, folder_id, received_at) VALUES (1, 1, 1, 5);
      INSERT INTO attachments (id, message_id, name) VALUES (1, 1, 'old.png');
    `);
    migrate(db);
    expect(db.prepare('SELECT name, content_id FROM attachments').all()).toEqual([
      { name: 'old.png', content_id: null },
    ]);
    db.exec("INSERT INTO attachment_contents (attachment_id, content) VALUES (1, x'0102')");
    db.exec('DELETE FROM messages WHERE id = 1');
    expect(db.prepare('SELECT count(*) AS n FROM attachment_contents').get()).toEqual({ n: 0 });
  });

  it('upgrades a version 10 database: drafts known so far, and Drafts folders read again', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, 10));
    db.exec(`
      INSERT INTO accounts (id, provider, email, display_name) VALUES (1, 'graph', 'a', 'A');
      INSERT INTO folders (id, account_id, name, role, sync_link, sync_pending)
      VALUES (1, 1, 'Drafts', 'drafts', 'link', 0), (2, 1, 'Inbox', 'inbox', 'link', 0);
      INSERT INTO messages (id, account_id, folder_id, remote_id, received_at)
      VALUES (1, 1, 1, 'written-here', 5), (2, 1, 1, 'written-elsewhere', 5),
        (3, 1, 2, 'received', 5), (4, 1, 1, NULL, 5);
      INSERT INTO drafts (message_id, kind, bcc_recipients)
      VALUES (1, 'new', '[{"name":"","address":"b@x.example"}]');
    `);
    migrate(db);
    expect(db.prepare('SELECT id, is_draft, bcc_recipients FROM messages').all()).toEqual([
      { id: 1, is_draft: 1, bcc_recipients: '[{"name":"","address":"b@x.example"}]' },
      { id: 2, is_draft: 0, bcc_recipients: '[]' },
      { id: 3, is_draft: 0, bcc_recipients: '[]' },
      // A demo draft, which has no provider.
      { id: 4, is_draft: 1, bcc_recipients: '[]' },
    ]);
    expect(db.prepare('SELECT adopted FROM drafts').all()).toEqual([{ adopted: 0 }]);
    expect(db.prepare('SELECT id, sync_link, sync_pending FROM folders').all()).toEqual([
      { id: 1, sync_link: null, sync_pending: 1 },
      { id: 2, sync_link: 'link', sync_pending: 0 },
    ]);
  });

  it('upgrades a version 11 database: attachments known so far are as the provider has them', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, 11));
    db.exec(`
      INSERT INTO accounts (id, provider, email, display_name) VALUES (1, 'graph', 'a', 'A');
      INSERT INTO folders (id, account_id, name) VALUES (1, 1, 'Inbox');
      INSERT INTO messages (id, account_id, folder_id, remote_id, received_at)
      VALUES (1, 1, 1, 'm', 5);
      INSERT INTO attachments (id, message_id, remote_id, name, content_type, size, is_inline)
      VALUES (1, 1, 'a', 'file.pdf', 'application/pdf', 10, 0);
    `);
    migrate(db);
    expect(
      db.prepare('SELECT pending, error, upload_url, upload_offset FROM attachments').all(),
    ).toEqual([{ pending: null, error: null, upload_url: null, upload_offset: 0 }]);
    expect(() => db.exec("UPDATE attachments SET pending = 'later'")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE attachments SET pending = 'unused'")).not.toThrow();
  });

  it('upgrades a version 12 database: texts without the pictures now shown, and sent mail taken for drafts', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, 12));
    const MB = 1024 * 1024;
    db.exec(`
      INSERT INTO accounts (id, provider, email, display_name) VALUES (1, 'graph', 'a', 'A');
      INSERT INTO folders (id, account_id, name, role, sync_link, sync_pending)
      VALUES (1, 1, 'Inbox', 'inbox', 'link', 0), (2, 1, 'Deleted', 'deleted', 'link', 0),
        (3, 1, 'Drafts', 'drafts', 'link', 0), (4, 1, 'Archive', 'archive', 'link', 0);
      INSERT INTO messages (id, account_id, folder_id, remote_id, received_at, is_draft)
      VALUES (1, 1, 1, 'photo', 5, 0), (2, 1, 1, 'kept', 5, 0), (3, 1, 1, 'huge', 5, 0),
        (4, 1, 1, 'unused', 5, 0), (5, 1, 1, 'document', 5, 0), (6, 1, 1, NULL, 5, 0),
        (7, 1, 1, 'written', 5, 1), (8, 1, 1, 'small', 5, 0),
        (9, 1, 2, 'sent', 5, 1), (10, 1, 3, 'draft', 5, 1), (11, 1, 4, 'archived', 5, 0);
      INSERT INTO drafts (message_id, kind) VALUES (7, 'new');
      INSERT INTO message_bodies (message_id, content_type, content)
      SELECT id, 'html', '<p><img src="cid:pic"></p>' FROM messages WHERE id <= 8;
      UPDATE message_bodies SET content = '<p>No picture</p>' WHERE message_id = 4;
      INSERT INTO attachments (id, message_id, remote_id, name, content_type, size, is_inline,
        content_id)
      VALUES (1, 1, 'a', 'photo.jpg', 'image/JPEG', ${20 * MB}, 1, 'pic'),
        (2, 2, 'a', 'shot.png', 'image/png', ${20 * MB}, 1, 'pic'),
        (3, 3, 'a', 'huge.png', 'image/png', ${25 * MB + 1}, 1, 'pic'),
        (4, 4, 'a', 'shot.png', 'image/png', ${20 * MB}, 1, 'pic'),
        (5, 5, 'a', 'plan.pdf', 'application/pdf', ${20 * MB}, 1, 'pic'),
        (6, 6, NULL, 'shot.png', 'image/png', ${20 * MB}, 1, 'pic'),
        (7, 7, 'a', 'shot.png', 'image/png', ${20 * MB}, 1, 'pic'),
        (8, 8, 'a', 'shot.png', 'image/png', ${5 * MB}, 1, 'pic');
      INSERT INTO attachment_contents (attachment_id, content) VALUES (2, x'01');
    `);
    migrate(db);
    // Only the text whose picture the old limit left out is fetched again.
    expect(db.prepare('SELECT message_id FROM message_bodies').all()).toEqual(
      [2, 3, 4, 5, 6, 7, 8].map((id) => ({ message_id: id })),
    );
    expect(db.prepare('SELECT id, sync_link, sync_pending FROM folders').all()).toEqual([
      { id: 1, sync_link: 'link', sync_pending: 0 },
      { id: 2, sync_link: null, sync_pending: 1 },
      { id: 3, sync_link: 'link', sync_pending: 0 },
      { id: 4, sync_link: 'link', sync_pending: 0 },
    ]);
  });

  it('upgrades a version 13 database: people from the mail stored so far, found by their words', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, 13));
    const people = (list: [string, string][]) =>
      JSON.stringify(list.map(([name, address]) => ({ name, address })));
    db.exec(`
      INSERT INTO accounts (id, provider, email, display_name) VALUES (1, 'graph', 'Me@X.example', 'Me');
      INSERT INTO folders (id, account_id, name, role) VALUES (1, 1, 'Inbox', 'inbox'),
        (2, 1, 'Sent Items', 'sent');
      INSERT INTO messages (id, account_id, folder_id, from_name, from_address, to_recipients,
        cc_recipients, bcc_recipients, received_at, is_draft)
      VALUES
        (1, 1, 1, 'Anna', 'anna@x.example', '${people([['Me', 'me@x.example']])}', '[]', '[]', 5, 0),
        (2, 1, 1, 'Me', 'me@x.example', '${people([['Ben', 'ben@x.example']])}',
          '${people([['Anna A', 'ANNA@x.example']])}', '${people([['', 'cy@x.example']])}', 7, 0),
        (3, 1, 2, 'Alias', 'alias@x.example', '${people([['Ben B', ' BEN@x.example ']])}', '[]',
          '[]', 9, 0),
        (4, 1, 1, 'Me', 'me@x.example', '${people([['Dora', 'dora@x.example']])}', '[]', '[]', 11, 1),
        (5, 1, 1, '', '', '[]', '[]', '[]', 13, 0),
        (6, 1, 1, '', 'anna@x.example', '[]', '[]', '[]', 15, 0);
    `);
    migrate(db);
    expect(
      db
        .prepare(
          'SELECT address, name, sent, received, last_at, name_at FROM people ORDER BY address',
        )
        .all(),
    ).toEqual([
      { address: 'anna@x.example', name: 'Anna A', sent: 1, received: 2, last_at: 15, name_at: 7 },
      { address: 'ben@x.example', name: 'Ben B', sent: 2, received: 0, last_at: 9, name_at: 9 },
      { address: 'cy@x.example', name: '', sent: 1, received: 0, last_at: 7, name_at: 0 },
    ]);
    const found = (query: string) =>
      db
        .prepare(
          'SELECT address FROM people WHERE id IN (SELECT rowid FROM people_fts WHERE people_fts MATCH ?) ORDER BY address',
        )
        .all(query)
        .map((row) => row.address);
    expect(found('"an"*')).toEqual(['anna@x.example']);
    expect(found('"b"*')).toEqual(['ben@x.example']);
    // Mail from now on counts as it comes.
    db.exec(`INSERT INTO messages (account_id, folder_id, from_name, from_address, received_at)
      VALUES (1, 1, 'Dora D', 'dora@x.example', 20)`);
    expect(found('"dora"*')).toEqual(['dora@x.example']);
  });

  it('upgrades a version 14 database: people counted afresh, without addresses for names', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, 14));
    const recipients = (list: [string, string][]) =>
      JSON.stringify(list.map(([name, address]) => ({ name, address })));
    db.exec(`
      INSERT INTO accounts (id, provider, email, display_name) VALUES (1, 'graph', 'me@x.example', 'Me');
      INSERT INTO folders (id, account_id, name, role) VALUES (1, 1, 'Inbox', 'inbox'),
        (2, 1, 'Sent Items', 'sent');
      CREATE TRIGGER people_from_sent_mail AFTER INSERT ON messages BEGIN SELECT 1; END;
      CREATE TRIGGER people_from_received_mail AFTER INSERT ON messages BEGIN SELECT 1; END;
      CREATE TRIGGER people_from_sent_draft AFTER UPDATE ON messages BEGIN SELECT 1; END;
      INSERT INTO people (account_id, address, name, sent) VALUES (1, 'gone@x.example', 'Gone', 1);
      INSERT INTO messages (id, account_id, folder_id, from_name, from_address, to_recipients,
        received_at)
      VALUES (1, 1, 1, '"Paula Kern"', 'paula@x.example', '[]', 5),
        (2, 1, 2, 'Me', 'me@x.example', '${recipients([['paula@x.example', 'paula@x.example']])}', 9);
    `);
    migrate(db);
    const people = () =>
      db.prepare('SELECT address, name, sent, received, last_at, name_at FROM people').all();
    expect(people()).toEqual([
      {
        address: 'paula@x.example',
        name: 'Paula Kern',
        sent: 1,
        received: 1,
        last_at: 9,
        name_at: 5,
      },
    ]);
    // From now on with the same rules.
    db.exec(`INSERT INTO messages (account_id, folder_id, from_name, from_address, received_at)
      VALUES (1, 1, 'paula@x.example', 'paula@x.example', 20)`);
    expect(people()).toEqual([
      {
        address: 'paula@x.example',
        name: 'Paula Kern',
        sent: 1,
        received: 2,
        last_at: 20,
        name_at: 5,
      },
    ]);
    const found = db
      .prepare('SELECT count(*) AS n FROM people_fts WHERE people_fts MATCH \'"kern"* OR "gone"*\'')
      .get();
    expect(found).toEqual({ n: 1 });
  });

  it('upgrades a version 17 database: no categories yet, folders read again, demo categories', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, 17));
    db.exec(`
      INSERT INTO accounts (id, provider, email, display_name)
      VALUES (1, 'graph', 'a', 'A'), (2, 'demo', 'b', 'B');
      INSERT INTO folders (id, account_id, name, remote_id, sync_link, sync_pending)
      VALUES (1, 1, 'Inbox', 'r1', 'link', 0), (2, 2, 'Inbox', NULL, NULL, 0);
      INSERT INTO messages (id, account_id, folder_id, remote_id, received_at)
      VALUES (1, 1, 1, 'm1', 5), (2, 2, 2, NULL, 5);
    `);
    migrate(db);
    expect(db.prepare('SELECT id, categories FROM messages').all()).toEqual([
      { id: 1, categories: '[]' },
      { id: 2, categories: '[]' },
    ]);
    expect(db.prepare('SELECT id, sync_link, sync_pending FROM folders').all()).toEqual([
      { id: 1, sync_link: null, sync_pending: 1 },
      { id: 2, sync_link: null, sync_pending: 0 },
    ]);
    expect(
      db.prepare('SELECT account_id, name, color FROM categories ORDER BY position').all(),
    ).toEqual([
      { account_id: 2, name: 'Important', color: 'preset0' },
      { account_id: 2, name: 'Follow up', color: 'preset1' },
      { account_id: 2, name: 'Personal', color: 'preset4' },
      { account_id: 2, name: 'Travel', color: 'preset5' },
      { account_id: 2, name: 'Work', color: 'preset7' },
      { account_id: 2, name: 'Family', color: 'preset8' },
    ]);
  });

  it('does not allow the same account of a provider twice', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const insert =
      "INSERT INTO accounts (provider, remote_id, email, display_name) VALUES ('graph', 'x', 'a', 'A')";
    db.exec(insert);
    expect(() => db.exec(insert)).toThrow();
  });
});
