// Every entry is one schema version. Never change an entry that was released: add a new one.
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE accounts (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    email TEXT NOT NULL,
    display_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
  ) STRICT;

  CREATE TABLE folders (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
    remote_id TEXT,
    name TEXT NOT NULL,
    role TEXT CHECK (role IN ('inbox', 'drafts', 'sent', 'deleted', 'junk', 'archive', 'outbox')),
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
    total_count INTEGER NOT NULL DEFAULT 0,
    unread_count INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX folders_by_account ON folders(account_id, sort_order);
  CREATE UNIQUE INDEX folders_by_remote_id ON folders(account_id, remote_id)
    WHERE remote_id IS NOT NULL;

  CREATE TABLE threads (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    remote_id TEXT
  ) STRICT;

  -- One row per message per folder. Recipients are JSON arrays of {name, address}.
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
    remote_id TEXT,
    subject TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    from_name TEXT NOT NULL DEFAULT '',
    from_address TEXT NOT NULL DEFAULT '',
    to_recipients TEXT NOT NULL DEFAULT '[]',
    cc_recipients TEXT NOT NULL DEFAULT '[]',
    received_at INTEGER NOT NULL,
    is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
    is_flagged INTEGER NOT NULL DEFAULT 0 CHECK (is_flagged IN (0, 1)),
    is_focused INTEGER NOT NULL DEFAULT 1 CHECK (is_focused IN (0, 1)),
    has_attachments INTEGER NOT NULL DEFAULT 0 CHECK (has_attachments IN (0, 1)),
    importance INTEGER NOT NULL DEFAULT 1 CHECK (importance IN (0, 1, 2))
  ) STRICT;
  CREATE INDEX messages_by_folder ON messages(folder_id, received_at DESC, id DESC);
  CREATE INDEX messages_by_folder_focus
    ON messages(folder_id, is_focused, received_at DESC, id DESC);
  CREATE INDEX messages_by_thread ON messages(thread_id);
  CREATE UNIQUE INDEX messages_by_remote_id ON messages(folder_id, remote_id)
    WHERE remote_id IS NOT NULL;

  CREATE TABLE message_bodies (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    content_type TEXT NOT NULL CHECK (content_type IN ('html', 'text')),
    content TEXT NOT NULL
  ) STRICT;

  CREATE TABLE attachments (
    id INTEGER PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    remote_id TEXT,
    name TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    is_inline INTEGER NOT NULL DEFAULT 0 CHECK (is_inline IN (0, 1))
  ) STRICT;
  CREATE INDEX attachments_by_message ON attachments(message_id);

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  -- Search index over the message headers. It only stores the index, the text stays in messages.
  CREATE VIRTUAL TABLE messages_fts USING fts5(
    subject, from_name, from_address, preview,
    content = 'messages', content_rowid = 'id',
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, subject, from_name, from_address, preview)
    VALUES (new.id, new.subject, new.from_name, new.from_address, new.preview);
  END;
  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, subject, from_name, from_address, preview)
    VALUES ('delete', old.id, old.subject, old.from_name, old.from_address, old.preview);
  END;
  CREATE TRIGGER messages_fts_update
  AFTER UPDATE OF subject, from_name, from_address, preview ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, subject, from_name, from_address, preview)
    VALUES ('delete', old.id, old.subject, old.from_name, old.from_address, old.preview);
    INSERT INTO messages_fts(rowid, subject, from_name, from_address, preview)
    VALUES (new.id, new.subject, new.from_name, new.from_address, new.preview);
  END;
  `,

  // The ID of an account at its provider, so a second sign-in finds the account again.
  `
  ALTER TABLE accounts ADD COLUMN remote_id TEXT;
  CREATE UNIQUE INDEX accounts_by_remote_id ON accounts(provider, remote_id)
    WHERE remote_id IS NOT NULL;
  `,

  // Header sync. sync_link is the address where the sync of a folder continues. sync_pending
  // says whether pages are waiting there: 0 none, 1 a round from the start, 2 a round of changes.
  // A message carries the round of its folder in which it was last seen, so a round from the
  // start can remove what it did not meet. A message ID is unique per account, not per folder:
  // it stays the same when the message moves.
  `
  ALTER TABLE folders ADD COLUMN sync_link TEXT;
  ALTER TABLE folders ADD COLUMN sync_pending INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE folders ADD COLUMN sync_round INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN sync_round INTEGER NOT NULL DEFAULT 0;
  DROP INDEX messages_by_remote_id;
  CREATE UNIQUE INDEX messages_by_remote_id ON messages(account_id, remote_id)
    WHERE remote_id IS NOT NULL;
  CREATE UNIQUE INDEX threads_by_remote_id ON threads(account_id, remote_id)
    WHERE remote_id IS NOT NULL;
  `,

  // Pictures that a message shows inside its text are kept, so the message reads the same
  // offline. content_id is the name by which the text refers to a picture. Other attachments
  // are fetched when the user opens or saves them.
  `
  ALTER TABLE attachments ADD COLUMN content_id TEXT;
  CREATE TABLE attachment_contents (
    attachment_id INTEGER PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
    content BLOB NOT NULL
  ) STRICT;
  `,

  // Lists sorted by sender or subject. Without these, every page deep in a large folder sorts
  // the whole folder again. The expressions have to match GROUP_KEYS in the store exactly.
  `
  CREATE INDEX messages_by_folder_sender ON messages(folder_id,
    (CASE WHEN from_name <> '' THEN from_name ELSE from_address END) COLLATE NOCASE,
    received_at DESC, id DESC);
  CREATE INDEX messages_by_folder_subject ON messages(folder_id, subject COLLATE NOCASE,
    received_at DESC, id DESC);
  `,

  // Search in the text of messages. The row ID is the message ID. The index keeps no copy of
  // the text: the core turns each stored text into words when it saves it, and fills the index
  // for texts that were stored before (setting search.textVersion). A text that goes, also with
  // its message, takes its words along.
  `
  CREATE VIRTUAL TABLE message_text_fts USING fts5(
    text,
    content = '', contentless_delete = 1,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER message_text_fts_delete AFTER DELETE ON message_bodies BEGIN
    DELETE FROM message_text_fts WHERE rowid = old.message_id;
  END;
  `,

  // Lists grouped into conversations ask for every message whether a newer one of its
  // conversation is in the same folder.
  `
  CREATE INDEX messages_by_folder_thread ON messages(folder_id, thread_id, received_at DESC,
    id DESC);
  `,

  // Changes the user made here that still have to reach the provider. They are applied here at
  // once and wait in this table until the provider took them, also across a restart. remote_id
  // names the message at the provider, which stays the same when it moves. data is JSON with
  // what the change sets and what the provider had before, which comes back if it refuses.
  // next_attempt_at is a time in milliseconds, 0 means now.
  `
  CREATE TABLE operations (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    remote_id TEXT,
    data TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX operations_by_account ON operations(account_id, next_attempt_at);
  CREATE INDEX operations_by_remote_id ON operations(account_id, remote_id, kind);
  `,

  // Drafts written here. The message holds what the list shows, this row what the editor needs:
  // the text the user writes, and below it the earlier message of a reply or forward, which is
  // kept as it came. version counts the saves here, saved_version is the one the provider has.
  // source_remote_id names the message that is answered or forwarded, so the provider can make
  // the draft part of its conversation. source_id is that message here, while it is stored.
  `
  CREATE TABLE drafts (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('new', 'reply', 'replyAll', 'forward')),
    source_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    source_remote_id TEXT,
    bcc_recipients TEXT NOT NULL DEFAULT '[]',
    text TEXT NOT NULL DEFAULT '',
    quote TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 0,
    saved_version INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  `,

  // Sending. send_requested_at is set while a draft waits in the Outbox to be sent, and
  // send_folder_id is the folder it waits to go back to if the provider refuses it.
  // send_attempted is set once the request to send left: if the answer did not arrive, the
  // message may be sent already, and it is not sent a second time. send_error holds why the
  // provider refused the last try.
  `
  ALTER TABLE drafts ADD COLUMN send_requested_at INTEGER;
  ALTER TABLE drafts ADD COLUMN send_folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL;
  ALTER TABLE drafts ADD COLUMN send_attempted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE drafts ADD COLUMN send_error TEXT;
  `,

  // Drafts written elsewhere. is_draft is set while a message is a draft, at the provider or
  // here, and bcc_recipients holds who it goes to in secret, which a draft needs to open in the
  // editor. A drafts row with adopted set belongs to a draft written elsewhere: its text was
  // taken from the message when it opened here. The Drafts folders are read again from the
  // start to learn which of their messages are drafts. Demo drafts have no provider.
  `
  ALTER TABLE messages ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0 CHECK (is_draft IN (0, 1));
  ALTER TABLE messages ADD COLUMN bcc_recipients TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE drafts ADD COLUMN adopted INTEGER NOT NULL DEFAULT 0;
  UPDATE messages SET is_draft = 1,
    bcc_recipients = (SELECT bcc_recipients FROM drafts WHERE message_id = messages.id)
  WHERE id IN (SELECT message_id FROM drafts);
  UPDATE messages SET is_draft = 1
  WHERE remote_id IS NULL AND folder_id IN (SELECT id FROM folders WHERE role = 'drafts');
  UPDATE folders SET sync_link = NULL, sync_pending = 1 WHERE role = 'drafts';
  `,

  // Attachments of drafts. pending says what waits for the provider: 'upload' (added here, the
  // content is stored until the draft is sent), 'remove' (removed here), 'inherited' (part of a
  // forward: the provider adds it when it makes the draft), 'refused' (the provider would not
  // take it, error says why) or 'unused' (a picture that left the text, kept here so undo brings
  // it back). A large file goes up in parts: upload_url is where, upload_offset how far it got.
  `
  ALTER TABLE attachments ADD COLUMN pending TEXT
    CHECK (pending IN ('upload', 'remove', 'inherited', 'refused', 'unused'));
  ALTER TABLE attachments ADD COLUMN error TEXT;
  ALTER TABLE attachments ADD COLUMN upload_url TEXT;
  ALTER TABLE attachments ADD COLUMN upload_offset INTEGER NOT NULL DEFAULT 0;
  `,

  // Pictures in the text are shown up to 25 MB, no longer up to 5 MB: texts that left larger
  // ones out are fetched again. Folders with a sent message that was taken for a draft are read
  // again from the start, which tells drafts from sent mail.
  `
  DELETE FROM message_bodies WHERE message_id IN (
    SELECT a.message_id FROM attachments a
      JOIN messages m ON m.id = a.message_id
      JOIN message_bodies b ON b.message_id = a.message_id
    WHERE m.remote_id IS NOT NULL AND a.pending IS NULL AND a.content_id IS NOT NULL
      AND a.size > 5242880 AND a.size <= 26214400
      AND lower(a.content_type) IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp',
        'image/bmp')
      AND b.content_type = 'html' AND instr(b.content, 'cid:' || a.content_id) > 0
      AND NOT EXISTS (SELECT 1 FROM attachment_contents c WHERE c.attachment_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.message_id = a.message_id));
  UPDATE folders SET sync_link = NULL, sync_pending = 1
  WHERE coalesce(role, '') NOT IN ('drafts', 'outbox') AND id IN (
    SELECT m.folder_id FROM messages m WHERE m.is_draft = 1 AND m.remote_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.message_id = m.id));
  `,

  // People to suggest as recipients, learned from the mail here. sent counts how often the user
  // wrote to an address (To, Cc or Bcc of mail from the account's address or in Sent Items),
  // received how often it wrote to the user. last_at is the time of the latest such message,
  // name the latest name given and name_at the time of its message, as mail comes in any order.
  `
  CREATE TABLE people (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    address TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    sent INTEGER NOT NULL DEFAULT 0,
    received INTEGER NOT NULL DEFAULT 0,
    last_at INTEGER NOT NULL DEFAULT 0,
    name_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE (account_id, address)
  ) STRICT;

  -- The words of the name, of the address before the "@" (local) and after it (domain), so
  -- a match in the name or the start of the address can count more than one in the domain.
  CREATE VIRTUAL TABLE people_fts USING fts5(
    name, local, domain,
    content = '', contentless_delete = 1,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER people_fts_insert AFTER INSERT ON people BEGIN
    INSERT INTO people_fts (rowid, name, local, domain)
    VALUES (new.id, new.name, substr(new.address, 1, instr(new.address, '@') - 1),
      substr(new.address, instr(new.address, '@') + 1));
  END;
  CREATE TRIGGER people_fts_delete AFTER DELETE ON people BEGIN
    DELETE FROM people_fts WHERE rowid = old.id;
  END;
  CREATE TRIGGER people_fts_update AFTER UPDATE OF name ON people
  WHEN old.name IS NOT new.name BEGIN
    DELETE FROM people_fts WHERE rowid = old.id;
    INSERT INTO people_fts (rowid, name, local, domain)
    VALUES (new.id, new.name, substr(new.address, 1, instr(new.address, '@') - 1),
      substr(new.address, instr(new.address, '@') + 1));
  END;
  `,

  // How the people are counted: the mail stored so far here, then by triggers each message as
  // it is stored, and a draft once it is sent. A name with an "@" is no name: Exchange gives the
  // address as name to a recipient without one. Quotes around a name go. Counting starts
  // afresh, also where it ran before.
  `
  DROP TRIGGER IF EXISTS people_from_sent_mail;
  DROP TRIGGER IF EXISTS people_from_received_mail;
  DROP TRIGGER IF EXISTS people_from_sent_draft;
  DELETE FROM people;

  INSERT INTO people (account_id, address, name, sent, received, last_at, name_at)
  SELECT account_id, address,
    coalesce(substr(max(CASE WHEN name <> '' THEN printf('%020d', at) || name END), 21), ''),
    sum(sent), sum(1 - sent), max(at), coalesce(max(CASE WHEN name <> '' THEN at END), 0)
  FROM (
    SELECT account_id, at, sent, address,
      CASE WHEN instr(name, '@') > 0 THEN '' ELSE trim(name, ' "''') END AS name
    FROM (
      SELECT m.account_id, m.received_at AS at, 1 AS sent,
        lower(trim(json_extract(r.value, '$.address'))) AS address,
        coalesce(json_extract(r.value, '$.name'), '') AS name
      FROM messages m JOIN accounts a ON a.id = m.account_id
        LEFT JOIN folders f ON f.id = m.folder_id, json_each(m.to_recipients) r
      WHERE m.is_draft = 0 AND (lower(m.from_address) = lower(a.email) OR f.role IS 'sent')
      UNION ALL
      SELECT m.account_id, m.received_at, 1, lower(trim(json_extract(r.value, '$.address'))),
        coalesce(json_extract(r.value, '$.name'), '')
      FROM messages m JOIN accounts a ON a.id = m.account_id
        LEFT JOIN folders f ON f.id = m.folder_id, json_each(m.cc_recipients) r
      WHERE m.is_draft = 0 AND (lower(m.from_address) = lower(a.email) OR f.role IS 'sent')
      UNION ALL
      SELECT m.account_id, m.received_at, 1, lower(trim(json_extract(r.value, '$.address'))),
        coalesce(json_extract(r.value, '$.name'), '')
      FROM messages m JOIN accounts a ON a.id = m.account_id
        LEFT JOIN folders f ON f.id = m.folder_id, json_each(m.bcc_recipients) r
      WHERE m.is_draft = 0 AND (lower(m.from_address) = lower(a.email) OR f.role IS 'sent')
      UNION ALL
      SELECT m.account_id, m.received_at, 0, lower(trim(m.from_address)), m.from_name
      FROM messages m JOIN accounts a ON a.id = m.account_id
        LEFT JOIN folders f ON f.id = m.folder_id
      WHERE m.is_draft = 0 AND NOT (lower(m.from_address) = lower(a.email) OR f.role IS 'sent')
    )
  )
  WHERE instr(address, '@') > 0
  GROUP BY account_id, address;

  CREATE TRIGGER people_from_sent_mail AFTER INSERT ON messages
  WHEN new.is_draft = 0 AND (
    lower(new.from_address) = (SELECT lower(email) FROM accounts WHERE id = new.account_id)
    OR (SELECT role FROM folders WHERE id = new.folder_id) IS 'sent') BEGIN
    INSERT INTO people (account_id, address, name, sent, last_at, name_at)
    SELECT new.account_id, address, name, 1, new.received_at,
      CASE WHEN name <> '' THEN new.received_at ELSE 0 END
    FROM (
      SELECT address,
        CASE WHEN instr(name, '@') > 0 THEN '' ELSE trim(name, ' "''') END AS name
      FROM (
        SELECT lower(trim(json_extract(value, '$.address'))) AS address,
          coalesce(json_extract(value, '$.name'), '') AS name FROM json_each(new.to_recipients)
        UNION ALL
        SELECT lower(trim(json_extract(value, '$.address'))),
          coalesce(json_extract(value, '$.name'), '') FROM json_each(new.cc_recipients)
        UNION ALL
        SELECT lower(trim(json_extract(value, '$.address'))),
          coalesce(json_extract(value, '$.name'), '') FROM json_each(new.bcc_recipients)))
    WHERE instr(address, '@') > 0
    ON CONFLICT (account_id, address) DO UPDATE SET sent = sent + 1,
      name = CASE WHEN excluded.name <> '' AND excluded.name_at >= name_at
        THEN excluded.name ELSE name END,
      name_at = CASE WHEN excluded.name <> '' AND excluded.name_at >= name_at
        THEN excluded.name_at ELSE name_at END,
      last_at = max(last_at, excluded.last_at);
  END;
  CREATE TRIGGER people_from_received_mail AFTER INSERT ON messages
  WHEN new.is_draft = 0 AND NOT (
    lower(new.from_address) = (SELECT lower(email) FROM accounts WHERE id = new.account_id)
    OR (SELECT role FROM folders WHERE id = new.folder_id) IS 'sent') BEGIN
    INSERT INTO people (account_id, address, name, received, last_at, name_at)
    SELECT new.account_id, lower(trim(new.from_address)), name, 1, new.received_at,
      CASE WHEN name <> '' THEN new.received_at ELSE 0 END
    FROM (
      SELECT
        CASE WHEN instr(new.from_name, '@') > 0 THEN '' ELSE trim(new.from_name, ' "''') END AS name
    )
    WHERE instr(new.from_address, '@') > 0
    ON CONFLICT (account_id, address) DO UPDATE SET received = received + 1,
      name = CASE WHEN excluded.name <> '' AND excluded.name_at >= name_at
        THEN excluded.name ELSE name END,
      name_at = CASE WHEN excluded.name <> '' AND excluded.name_at >= name_at
        THEN excluded.name_at ELSE name_at END,
      last_at = max(last_at, excluded.last_at);
  END;
  CREATE TRIGGER people_from_sent_draft AFTER UPDATE OF is_draft ON messages
  WHEN old.is_draft = 1 AND new.is_draft = 0 BEGIN
    INSERT INTO people (account_id, address, name, sent, last_at, name_at)
    SELECT new.account_id, address, name, 1, new.received_at,
      CASE WHEN name <> '' THEN new.received_at ELSE 0 END
    FROM (
      SELECT address,
        CASE WHEN instr(name, '@') > 0 THEN '' ELSE trim(name, ' "''') END AS name
      FROM (
        SELECT lower(trim(json_extract(value, '$.address'))) AS address,
          coalesce(json_extract(value, '$.name'), '') AS name FROM json_each(new.to_recipients)
        UNION ALL
        SELECT lower(trim(json_extract(value, '$.address'))),
          coalesce(json_extract(value, '$.name'), '') FROM json_each(new.cc_recipients)
        UNION ALL
        SELECT lower(trim(json_extract(value, '$.address'))),
          coalesce(json_extract(value, '$.name'), '') FROM json_each(new.bcc_recipients)))
    WHERE instr(address, '@') > 0
    ON CONFLICT (account_id, address) DO UPDATE SET sent = sent + 1,
      name = CASE WHEN excluded.name <> '' AND excluded.name_at >= name_at
        THEN excluded.name ELSE name END,
      name_at = CASE WHEN excluded.name <> '' AND excluded.name_at >= name_at
        THEN excluded.name_at ELSE name_at END,
      last_at = max(last_at, excluded.last_at);
  END;
  `,
  // Signatures of an account, as HTML the editor wrote. for_new marks the one a new mail starts
  // with, for_replies the one of replies and forwards; at most one of each per account.
  `
  CREATE TABLE signatures (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    html TEXT NOT NULL,
    for_new INTEGER NOT NULL DEFAULT 0 CHECK (for_new IN (0, 1)),
    for_replies INTEGER NOT NULL DEFAULT 0 CHECK (for_replies IN (0, 1)),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX signatures_by_account ON signatures(account_id);
  `,
  // How a draft is written. For 'text', text and quote hold plain text instead of HTML.
  `
  ALTER TABLE drafts ADD COLUMN format TEXT NOT NULL DEFAULT 'html'
    CHECK (format IN ('html', 'text'));
  `,
  // Categories. messages.categories holds the names of a message's categories as a JSON array.
  // The table holds the categories of each account, with Outlook's colour ('preset0' to
  // 'preset24', or 'none'); position keeps the provider's order. Folders of a provider are read
  // again from the start, to learn the categories of the mail already here. The demo accounts
  // get categories of their own.
  `
  ALTER TABLE messages ADD COLUMN categories TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE categories (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    color TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (account_id, name)
  ) STRICT;
  INSERT INTO categories (account_id, name, color, position)
    SELECT a.id, c.name, c.color, c.position FROM accounts a, (
      SELECT 'Important' AS name, 'preset0' AS color, 0 AS position
      UNION ALL SELECT 'Follow up', 'preset1', 1
      UNION ALL SELECT 'Personal', 'preset4', 2
      UNION ALL SELECT 'Travel', 'preset5', 3
      UNION ALL SELECT 'Work', 'preset7', 4
      UNION ALL SELECT 'Family', 'preset8', 5) c
    WHERE a.provider = 'demo';
  UPDATE folders SET sync_link = NULL, sync_pending = 1 WHERE remote_id IS NOT NULL;
  `,
];
