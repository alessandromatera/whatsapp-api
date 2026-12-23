import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import { proto, WAMessageStubType } from "@whiskeysockets/baileys";
import type { BaileysEventMap, Chat, Contact, WAMessage, WAMessageKey } from "@whiskeysockets/baileys";
import { readContent, readCorrection } from "./content";
import type { Content, MediaSource, MessageType } from "./content";
import { bareJid, isBroadcastList, isChat, isGroup, isLid, isPhone } from "./jid";

export interface ChatMessage {
  /** ISO 8601 */
  date: string;
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  type: MessageType;
}

export interface ChatInfo {
  archived: boolean;
  id: string;
  /** Hidden behind a code on the phone. */
  locked: boolean;
  muted: boolean;
  name: string;
  type: "group" | "private";
}

export interface UnreadChat extends ChatInfo {
  /** The user marked the chat as unread by hand. With nothing else unread, `messages` holds the last one received. */
  markedUnread: boolean;
  /** Oldest first. */
  messages: ChatMessage[];
  unreadCount: number;
}

export interface IncomingMessage extends ChatMessage {
  chat: ChatInfo;
}

export interface UnreadOptions {
  includeArchived?: boolean;
  includeLocked?: boolean;
  /** Newest messages returned per chat. `unreadCount` always counts all of them. */
  limitPerChat?: number;
}

export type StoreEvents = Partial<BaileysEventMap>;

interface MessageRow { chat: string; id: string; sender: string; text: string; ts: number; type: MessageType }
interface ChatRow { archived: number; id: string; locked: number; marked_unread: number; muted_until: number; name: string | null }

const { READ } = proto.WebMessageInfo.Status;
const DAY = 86400;
/** Keeps one very busy chat that is never opened from growing without limit. */
const MAX_PER_CHAT = 2000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  name TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,
  muted_until INTEGER NOT NULL DEFAULT 0,
  marked_unread INTEGER NOT NULL DEFAULT 0,
  -- everything up to this second has been read
  read_until INTEGER NOT NULL DEFAULT 0,
  -- unread count and newest message time given by WhatsApp when the device was linked, until resolved
  sync_unread INTEGER,
  sync_until INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  chat TEXT NOT NULL,
  id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  sender TEXT NOT NULL,
  type TEXT NOT NULL,
  text TEXT NOT NULL,
  read INTEGER NOT NULL,
  -- how to download a photo or a voice message, as JSON
  media TEXT,
  UNIQUE (chat, id)
);
CREATE INDEX IF NOT EXISTS messages_time ON messages (chat, ts);
CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender);
CREATE INDEX IF NOT EXISTS messages_unread ON messages (chat) WHERE read = 0;
CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, name TEXT, notify TEXT);
-- phone id -> hidden id of the same person
CREATE TABLE IF NOT EXISTS aliases (phone TEXT PRIMARY KEY, lid TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS aliases_lid ON aliases (lid);
-- reads that arrived before their message
CREATE TABLE IF NOT EXISTS early_reads (chat TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (chat, id));
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** Decoded protobufs answer with defaults for absent fields, so only the fields really sent count. */
function sent<T extends object, K extends keyof T>(source: T, key: K): NonNullable<T[K]> | undefined {
  return Object.prototype.hasOwnProperty.call(source, key) ? (source[key] ?? undefined) : undefined;
}

/** Timestamps arrive as numbers or Long objects. */
const seconds = (value: unknown): number => Number(value ?? 0) || 0;

/**
 * The messages other people sent, the names, and what has been read.
 *
 * Read state never comes from a counter: Baileys only says "+1" for each message. A read of one message
 * covers everything older in that chat, and a message is unread until such a read arrives.
 */
export class MessageStore {
  private readonly db: DatabaseSync;
  /** Phone id of the account */
  private me?: string;
  private readonly statements = new Map<string, StatementSync>();

  constructor(db: DatabaseSync, private readonly retentionDays = 7) {
    this.db = db;
    db.exec(SCHEMA);
    const has = (column: string): boolean => !!this.get("SELECT 1 FROM pragma_table_info('messages') WHERE name = ?", column);
    // Files made by version 0.2.0 and 0.1.0
    if (has("image")) db.exec("ALTER TABLE messages RENAME COLUMN image TO media");
    else if (!has("media")) db.exec("ALTER TABLE messages ADD COLUMN media TEXT");
    this.me = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'me'")?.value;
  }

  /** Tells the store whose account this is. Another account's data is dropped. */
  setMe(me: { id: string; lid?: string }): void {
    const phone = bareJid(me.id);
    this.transaction(() => {
      if (this.me && this.me !== phone) this.clear();
      this.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('me', ?)", phone);
      if (me.lid) this.link(phone, me.lid);
    });
    this.me = phone;
  }

  /**
   * Applies one batch of Baileys events and returns the messages that were new.
   *
   * `catchingUp`: the connection has only just come back. "Chat read" has no time in it, so it may be older
   * than messages of the same batch and must not mark them. Their own receipts tell which were read.
   */
  ingest(events: StoreEvents, catchingUp = false): IncomingMessage[] {
    const added: MessageRow[] = [];
    this.transaction(() => {
      const mapping = events["lid-mapping.update"];
      if (mapping) this.link(mapping.pn, mapping.lid);
      const history = events["messaging-history.set"];
      if (history) this.addHistory(history);
      for (const contact of events["contacts.upsert"] ?? []) this.saveContact(contact);
      for (const contact of events["contacts.update"] ?? []) this.saveContact(contact);
      for (const group of [...(events["groups.upsert"] ?? []), ...(events["groups.update"] ?? [])]) {
        if (group.id && group.subject) this.saveChat({ id: group.id, name: group.subject });
      }
      for (const chat of events["chats.upsert"] ?? []) this.saveChat(chat);

      for (const message of events["messages.upsert"]?.messages ?? []) {
        const row = this.addLive(message);
        if (row) added.push(row);
      }
      for (const { key, update } of events["messages.update"] ?? []) this.updateMessage(key, update);
      for (const { key, receipt } of events["message-receipt.update"] ?? []) {
        if (!key.fromMe && receipt.readTimestamp && this.isMe(receipt.userJid)) this.markRead(key);
      }

      for (const chat of events["chats.update"] ?? []) {
        this.saveChat(chat as Partial<Chat>);
        this.applyChatRead(chat as Partial<Chat>, catchingUp);
      }
      const lock = events["chats.lock"];
      if (lock) this.setChat(lock.id, "locked", lock.locked ? 1 : 0);

      const deleted = events["messages.delete"];
      if (deleted && "keys" in deleted) for (const key of deleted.keys) this.deleteMessage(key);
      else if (deleted) this.run("DELETE FROM messages WHERE chat = ?", this.resolve(deleted.jid));
      for (const id of events["chats.delete"] ?? []) {
        this.run("DELETE FROM messages WHERE chat = ?", this.resolve(id));
        this.run("DELETE FROM chats WHERE id = ?", this.resolve(id));
      }
    });
    return added
      // The same batch can also bring the deletion of a message
      .filter((row) => this.get("SELECT 1 FROM messages WHERE chat = ? AND id = ?", row.chat, row.id))
      .map((row) => ({ ...this.toMessage(row), chat: this.toChat(this.chatRow(row.chat)) }));
  }

  /** Chats with something unread, the most recent first. */
  unread(options: UnreadOptions = {}): UnreadChat[] {
    const limit = Math.max(1, Math.floor(options.limitPerChat ?? 100));
    const chats = this.all<ChatRow & { unread: number }>(`
      SELECT * FROM (
        SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat = c.id AND m.read = 0) AS unread,
          (SELECT MAX(ts) FROM messages m WHERE m.chat = c.id) AS last
        FROM chats c)
      WHERE (unread > 0 OR marked_unread = 1) AND (archived = 0 OR ?) AND (locked = 0 OR ?)
      ORDER BY last DESC, id`, options.includeArchived ? 1 : 0, options.includeLocked ? 1 : 0);
    return chats.map((chat) => {
      const rows = chat.unread
        ? this.all<MessageRow>("SELECT * FROM messages WHERE chat = ? AND read = 0 ORDER BY ts DESC, seq DESC LIMIT ?", chat.id, limit)
        : this.all<MessageRow>("SELECT * FROM messages WHERE chat = ? ORDER BY ts DESC, seq DESC LIMIT 1", chat.id);
      return {
        ...this.toChat(chat),
        markedUnread: chat.marked_unread === 1,
        messages: rows.reverse().map((row) => this.toMessage(row)),
        unreadCount: chat.unread
      };
    });
  }

  /** How to download the photo or the voice of a message, if it has one and it is known. */
  media(chat: string, id: string): { kind: "audio" | "image"; source: MediaSource } | undefined {
    const row = this.get<{ media: string | null; type: MessageType }>("SELECT media, type FROM messages WHERE chat = ? AND id = ?", this.resolve(chat), id);
    return row?.media ? { kind: row.type === "image" ? "image" : "audio", source: JSON.parse(row.media) as MediaSource } : undefined;
  }

  /** Every known chat, the most recent first. */
  chats(): ChatInfo[] {
    return this.all<ChatRow>(`SELECT * FROM chats c
      ORDER BY (SELECT MAX(ts) FROM messages m WHERE m.chat = c.id) DESC NULLS LAST, name, id`).map((row) => this.toChat(row));
  }

  /** The id a chat has now. WhatsApp replaces phone numbers with hidden ids over time. */
  chatId(id: string): string {
    return this.resolve(id);
  }

  hasUnnamedGroups(): boolean {
    return !!this.get("SELECT 1 FROM chats WHERE name IS NULL AND id LIKE '%@g.us' LIMIT 1");
  }

  /** Read messages go after the retention time. Unread ones stay until read, up to a limit per chat. */
  prune(now = Date.now()): void {
    const before = Math.floor(now / 1000) - this.retentionDays * DAY;
    this.transaction(() => {
      this.run("DELETE FROM messages WHERE read = 1 AND ts < ?", before);
      this.run("DELETE FROM early_reads WHERE at < ?", before);
      for (const { chat } of this.all<{ chat: string }>("SELECT chat FROM messages GROUP BY chat HAVING COUNT(*) > ?", MAX_PER_CHAT)) {
        this.run(`DELETE FROM messages WHERE chat = ?1 AND seq NOT IN
          (SELECT seq FROM messages WHERE chat = ?1 ORDER BY ts DESC, seq DESC LIMIT ?2)`, chat, MAX_PER_CHAT);
      }
    });
  }

  clear(): void {
    this.transaction(() => {
      for (const table of ["chats", "messages", "contacts", "aliases", "early_reads", "meta"]) this.db.exec(`DELETE FROM ${table}`);
    });
    this.me = undefined;
  }

  // --- Events -----------------------------------------------------------------------------------------------

  /** Sent when the device is linked. Only the first kind of chunk carries unread counts, and those are absolute. */
  private addHistory(history: BaileysEventMap["messaging-history.set"]): void {
    for (const { lid, pn } of history.lidPnMappings ?? []) if (lid && pn) this.link(pn, lid);
    for (const contact of history.contacts ?? []) this.saveContact(contact);
    const touched = new Set<string>();

    for (const chat of history.chats ?? []) {
      this.saveChat(chat);
      const count = sent(chat, "unreadCount");
      const id = this.resolve(chat.id ?? "");
      if (count === undefined || !isChat(id)) continue;
      const until = seconds(chat.conversationTimestamp) || Math.floor(Date.now() / 1000);
      this.run("UPDATE chats SET sync_unread = ?, sync_until = ?, read_until = 0, marked_unread = ? WHERE id = ?",
        Math.max(count, 0), until, sent(chat, "markedAsUnread") || count < 0 ? 1 : 0, id);
      this.run("UPDATE messages SET read = 1 WHERE chat = ? AND ts <= ?", id, until);
      touched.add(id);
    }

    // Oldest first, so an edit or a deletion finds the message it changes
    const messages = [...(history.messages ?? [])].sort((a, b) => seconds(a.messageTimestamp) - seconds(b.messageTimestamp));
    for (const message of messages) {
      const chat = this.chatOf(message.key);
      if (!chat || this.correct(chat, message) || message.key.fromMe) continue;
      // Read until the unread count of the chat says otherwise
      if (this.insert(chat, message, true)) touched.add(chat);
    }
    for (const chat of touched) this.applySyncCount(chat);
  }

  /** The unread messages at link time are the newest N. Older chunks may still have to bring some of them. */
  private applySyncCount(chat: string): void {
    const row = this.get<{ sync_unread: number | null; sync_until: number }>("SELECT sync_unread, sync_until FROM chats WHERE id = ?", chat);
    if (!row || row.sync_unread === null) return;
    const newest = this.all<{ id: string; ts: number }>(
      "SELECT id, ts FROM messages WHERE chat = ? AND ts <= ? ORDER BY ts DESC, seq DESC LIMIT ?", chat, row.sync_until, row.sync_unread);
    for (const { id } of newest) this.run("UPDATE messages SET read = 0 WHERE chat = ? AND id = ?", chat, id);
    if (newest.length === row.sync_unread) {
      const until = newest.length ? newest[newest.length - 1].ts - 1 : row.sync_until;
      this.run("UPDATE chats SET sync_unread = NULL, read_until = MAX(read_until, ?) WHERE id = ?", until, chat);
    }
    for (const { id } of newest) this.takeEarlyRead(chat, id);
  }

  private addLive(message: WAMessage): MessageRow | null {
    const chat = this.chatOf(message.key);
    if (!chat || this.correct(chat, message)) return null;
    if (message.key.fromMe) {
      // Answering a chat means having read it
      if (readContent(message)) this.readUpTo(chat, seconds(message.messageTimestamp) - 1);
      return null;
    }
    const row = this.insert(chat, message, false);
    // Messages of the time offline can arrive with their read already inside
    const readByMe = (message.userReceipt ?? []).some((receipt) => receipt.readTimestamp && this.isMe(receipt.userJid));
    if (seconds(message.status) >= READ || readByMe) this.markRead(message.key);
    return row;
  }

  /** Stores a message from someone else. Returns it when it is new. */
  private insert(chat: string, message: WAMessage, read: boolean): MessageRow | null {
    const content = readContent(message);
    const { id } = message.key;
    if (!content || !id) return null;
    const known = this.get<{ type: MessageType }>("SELECT type FROM messages WHERE chat = ? AND id = ?", chat, id);
    if (known) {
      // The sender repeats a message that could not be decrypted
      if (known.type === "unavailable" && content.type !== "unavailable") this.setContent(chat, id, content);
      return null;
    }
    const sender = isGroup(chat) ? this.senderOf(message) : chat;
    const ts = seconds(message.messageTimestamp);
    this.run("INSERT OR IGNORE INTO chats (id) VALUES (?)", chat);
    const { read_until } = this.get<{ read_until: number }>("SELECT read_until FROM chats WHERE id = ?", chat)!;
    this.run("INSERT INTO messages (chat, id, ts, sender, type, text, read, media) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      chat, id, ts, sender, content.type, content.text, read || ts <= read_until ? 1 : 0, content.media ? JSON.stringify(content.media) : null);
    if (message.pushName) this.saveContact({ id: sender, notify: message.pushName });
    if (!read) this.takeEarlyRead(chat, id);
    return { chat, id, sender, text: content.text, ts, type: content.type };
  }

  /** Handles deletions and edits. Returns whether the message was one. */
  private correct(chat: string, message: WAMessage): boolean {
    const correction = readCorrection(message);
    if (!correction) return false;
    if (!correction.edited) this.run("DELETE FROM messages WHERE chat = ? AND id = ?", chat, correction.id);
    else {
      const content = readContent({ key: message.key, message: correction.edited });
      if (content) this.setContent(chat, correction.id, content);
    }
    return true;
  }

  private updateMessage(key: WAMessageKey, update: Partial<WAMessage>): void {
    const chat = this.chatOf(key);
    if (!chat || !key.id || key.fromMe) return;
    if (update.message) {
      const content = readContent({ key, message: update.message });
      if (content) this.setContent(chat, key.id, content);
    } else if (update.message === null && update.messageStubType === WAMessageStubType.REVOKE) this.deleteMessage(key);
    // On a message I sent, the same status means that the other person read it
    if (seconds(update.status) >= READ) this.markRead(key);
  }

  private applyChatRead(update: Partial<Chat>, catchingUp: boolean): void {
    const count = sent(update, "unreadCount");
    if (!update.id || count === undefined || count > 0) return; // positive: "+1 message", already counted
    if (count < 0) return this.setChat(update.id, "marked_unread", 1);
    this.setChat(update.id, "marked_unread", 0);
    if (catchingUp) return;
    const chat = this.resolve(update.id);
    const { last } = this.get<{ last: number | null }>("SELECT MAX(ts) AS last FROM messages WHERE chat = ?", chat)!;
    if (last !== null) this.readUpTo(chat, last);
  }

  // --- Read state -------------------------------------------------------------------------------------------

  private markRead(key: WAMessageKey): void {
    const chat = this.chatOf(key);
    if (!chat || !key.id) return;
    const row = this.get<{ ts: number }>("SELECT ts FROM messages WHERE chat = ? AND id = ?", chat, key.id);
    if (!row) {
      this.run("INSERT OR REPLACE INTO early_reads (chat, id, at) VALUES (?, ?, ?)", chat, key.id, Math.floor(Date.now() / 1000));
      return;
    }
    this.run("UPDATE messages SET read = 1 WHERE chat = ? AND id = ?", chat, key.id);
    // Another message of the same second may still be unread
    this.readUpTo(chat, row.ts - 1);
  }

  private readUpTo(chat: string, ts: number): void {
    this.run("UPDATE messages SET read = 1 WHERE chat = ? AND read = 0 AND ts <= ?", chat, ts);
    this.run("UPDATE chats SET read_until = MAX(read_until, ?), marked_unread = 0, sync_unread = NULL WHERE id = ?", ts, chat);
  }

  private takeEarlyRead(chat: string, id: string): void {
    if (!this.get("SELECT 1 FROM early_reads WHERE chat = ? AND id = ?", chat, id)) return;
    this.run("DELETE FROM early_reads WHERE chat = ? AND id = ?", chat, id);
    this.markRead({ id, remoteJid: chat });
  }

  // --- Chats, people, names -----------------------------------------------------------------------------------

  private saveChat(chat: Partial<Chat>): void {
    if (!chat.id) return;
    if (isPhone(chat.id) && chat.accountLid && isLid(chat.accountLid)) this.link(chat.id, chat.accountLid);
    const name = sent(chat, "name");
    if (name && !isGroup(chat.id)) this.saveContact({ id: chat.id, name });
    if (name && isGroup(chat.id)) this.setChat(chat.id, "name", name);
    const archived = sent(chat, "archived");
    if (archived !== undefined) this.setChat(chat.id, "archived", archived ? 1 : 0);
    const locked = sent(chat, "locked");
    if (locked !== undefined) this.setChat(chat.id, "locked", locked ? 1 : 0);
    // null means "not muted any more"
    if ("muteEndTime" in chat && Object.prototype.hasOwnProperty.call(chat, "muteEndTime")) {
      this.setChat(chat.id, "muted_until", seconds(chat.muteEndTime));
    }
  }

  private setChat(jid: string, column: "archived" | "locked" | "marked_unread" | "muted_until" | "name", value: number | string): void {
    const id = this.resolve(jid);
    if (!isChat(id)) return;
    this.run(`INSERT INTO chats (id, ${column}) VALUES (?1, ?2) ON CONFLICT (id) DO UPDATE SET ${column} = ?2`, id, value);
  }

  private saveContact(contact: Partial<Contact>): void {
    if (!contact.id || isGroup(contact.id)) return;
    const phone = contact.phoneNumber ?? (isPhone(bareJid(contact.id)) ? contact.id : undefined);
    const lid = contact.lid ?? (isLid(bareJid(contact.id)) ? contact.id : undefined);
    if (phone && lid) this.link(phone, lid);
    const id = this.resolve(contact.id);
    const notify = contact.notify || contact.verifiedName || null;
    if (!isChat(id) || (!contact.name && !notify)) return;
    this.run(`INSERT INTO contacts (id, name, notify) VALUES (?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET
      name = COALESCE(?2, name), notify = COALESCE(?3, notify)`, id, contact.name || null, notify);
  }

  /** The same person has a phone id and a hidden id, and WhatsApp uses both. Everything is kept under the hidden one. */
  private link(phoneJid: string, lidJid: string): void {
    const phone = bareJid(phoneJid);
    const lid = bareJid(lidJid);
    if (!isPhone(phone) || !isLid(lid) || this.resolve(phone) === lid) return;
    this.run("INSERT OR REPLACE INTO aliases (phone, lid) VALUES (?, ?)", phone, lid);

    this.run(`INSERT INTO contacts (id, name, notify) SELECT ?2, name, notify FROM contacts WHERE id = ?1
      ON CONFLICT (id) DO UPDATE SET name = COALESCE(name, excluded.name), notify = COALESCE(notify, excluded.notify)`, phone, lid);
    this.run("DELETE FROM contacts WHERE id = ?", phone);
    this.run("UPDATE messages SET sender = ? WHERE sender = ?", lid, phone);
    for (const table of ["messages", "early_reads"]) {
      this.run(`UPDATE OR IGNORE ${table} SET chat = ? WHERE chat = ?`, lid, phone);
      this.run(`DELETE FROM ${table} WHERE chat = ?`, phone);
    }
    this.run(`INSERT INTO chats SELECT ?2, name, archived, locked, muted_until, marked_unread, read_until, sync_unread, sync_until
      FROM chats WHERE id = ?1
      ON CONFLICT (id) DO UPDATE SET archived = MAX(archived, excluded.archived), locked = MAX(locked, excluded.locked),
        muted_until = MAX(muted_until, excluded.muted_until), marked_unread = MAX(marked_unread, excluded.marked_unread),
        read_until = MAX(read_until, excluded.read_until), sync_unread = COALESCE(sync_unread, excluded.sync_unread),
        sync_until = COALESCE(sync_until, excluded.sync_until)`, phone, lid);
    this.run("DELETE FROM chats WHERE id = ?", phone);
  }

  private resolve(jid: string): string {
    const id = bareJid(jid);
    return (isPhone(id) && this.get<{ lid: string }>("SELECT lid FROM aliases WHERE phone = ?", id)?.lid) || id;
  }

  /** The chat a message belongs to, or null for status updates, channels and the like. */
  private chatOf(key: WAMessageKey): string | null {
    const remote = key.remoteJid;
    if (!remote) return null;
    this.linkPair(remote, key.remoteJidAlt);
    // A message to a broadcast list belongs to the private chat with its sender
    const id = isBroadcastList(remote) && !key.fromMe && key.participant ? key.participant : remote;
    const chat = this.resolve(id);
    return isChat(chat) ? chat : null;
  }

  private senderOf(message: WAMessage): string {
    const sender = message.key.participant || message.participant || "";
    this.linkPair(sender, message.key.participantAlt);
    return this.resolve(sender);
  }

  private linkPair(jid: string, alt: string | null | undefined): void {
    if (!alt) return;
    if (isLid(bareJid(jid))) this.link(alt, jid);
    else this.link(jid, alt);
  }

  private nameOf(id: string): string {
    const contact = this.get<{ name: string | null; notify: string | null }>("SELECT name, notify FROM contacts WHERE id = ?", id);
    if (contact) return (contact.name ?? contact.notify)!;
    const phone = isPhone(id) ? id : this.get<{ phone: string }>("SELECT phone FROM aliases WHERE lid = ?", id)?.phone;
    return phone ? `+${phone.split("@")[0]}` : "Unknown";
  }

  private isMe(jid: string | null | undefined): boolean {
    return !!jid && !!this.me && this.resolve(jid) === this.resolve(this.me);
  }

  // --- Rows ---------------------------------------------------------------------------------------------------

  private chatRow(id: string): ChatRow {
    return this.get<ChatRow>("SELECT * FROM chats WHERE id = ?", id)!;
  }

  private toChat(row: ChatRow): ChatInfo {
    const group = isGroup(row.id);
    return {
      archived: row.archived === 1,
      id: row.id,
      locked: row.locked === 1,
      // -1: for ever. Otherwise a time, in seconds or in milliseconds
      muted: row.muted_until < 0 || row.muted_until > (row.muted_until > 1e11 ? Date.now() : Date.now() / 1000),
      name: group ? (row.name ?? "Unknown group") : this.nameOf(row.id),
      type: group ? "group" : "private"
    };
  }

  private toMessage(row: MessageRow): ChatMessage {
    return {
      date: new Date(row.ts * 1000).toISOString(),
      id: row.id,
      senderId: row.sender,
      senderName: this.nameOf(row.sender),
      // Mentions are written with the id of the person
      text: row.text.replace(/@(\d{5,})/g, (mention, user: string) => {
        const name = [`${user}@lid`, `${user}@s.whatsapp.net`].map((jid) => this.nameOf(this.resolve(jid)))
          .find((found) => found !== "Unknown" && !found.startsWith("+"));
        return name ? `@${name}` : mention;
      }),
      type: row.type
    };
  }

  private setContent(chat: string, id: string, content: Content): void {
    // An edited caption comes without the photo
    this.run("UPDATE messages SET type = ?, text = ?, media = COALESCE(?, media) WHERE chat = ? AND id = ?",
      content.type, content.text, content.media ? JSON.stringify(content.media) : null, chat, id);
  }

  private deleteMessage(key: WAMessageKey): void {
    const chat = this.chatOf(key);
    if (chat && key.id) this.run("DELETE FROM messages WHERE chat = ? AND id = ?", chat, key.id);
  }

  // --- SQLite -------------------------------------------------------------------------------------------------

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, statement = this.db.prepare(sql));
    return statement;
  }

  private run(sql: string, ...values: Array<number | string | null>): void {
    this.statement(sql).run(...values);
  }

  private get<T = unknown>(sql: string, ...values: Array<number | string>): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }

  private all<T>(sql: string, ...values: Array<number | string>): T[] {
    return this.statement(sql).all(...values) as T[];
  }

  private transaction(work: () => void): void {
    if (this.db.isTransaction) return work();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
