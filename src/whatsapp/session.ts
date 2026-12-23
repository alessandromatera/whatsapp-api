import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BufferJSON, DisconnectReason, downloadContentFromMessage, fetchLatestWaWebVersion, makeWASocket, proto, useSqliteAuthState } from "@whiskeysockets/baileys";
import type { BaileysEventMap, ConnectionState, UserFacingSocketConfig, WASocket } from "@whiskeysockets/baileys";
import { MessageStore } from "./store";
import type { ChatInfo, IncomingMessage, UnreadChat, UnreadOptions } from "./store";
import { skipUnreadableRecords } from "./unreadable-records";

export type SessionState =
  | "stopped"
  | "connecting"
  /** `qr` holds the text to show as a QR code. */
  | "qr"
  | "connected"
  /** Waiting before the next attempt. */
  | "reconnecting"
  /** Nobody scanned the QR code in time. Call `link()` for a new one. */
  | "qr-expired"
  /** The device was unlinked on the phone. Call `link()`. */
  | "logged-out"
  /** WhatsApp refused the session, or another program uses it. It does not reconnect by itself. */
  | "refused";

export interface SessionStatus {
  detail?: string;
  qr?: string;
  state: SessionState;
}

export interface SessionLog {
  error(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

export interface SessionOptions {
  /** SQLite file with the session keys and the messages. Private: whoever has it can read the account. */
  file: string;
  log?: SessionLog;
  /** For tests. */
  makeSocket?: (config: UserFacingSocketConfig) => WASocket;
  /** How long messages stay in the file after they were read. */
  retentionDays?: number;
}

interface SessionEvents {
  message: [IncomingMessage];
  status: [SessionStatus];
}

type SqliteAuth = Awaited<ReturnType<typeof useSqliteAuthState>>;

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
/** After a reconnect, changes made on the phone in the meantime still come in for a while. */
const CATCH_UP_MS = 60_000;
const PRUNE_EVERY_MS = 6 * 3_600_000;
const MESSAGE_KEY_DAYS = 30;
/** The sender decides how big a photo or a voice message is. */
const MEDIA_MAX_BYTES = 20 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 60_000;
/** WhatsApp refuses clients that report a version too old for it. */
const OUTDATED = 405;
const silent = (): void => undefined;

/**
 * One linked WhatsApp device. It only listens: it never sends messages or read receipts, and never shows the
 * account as online.
 */
export class WhatsAppSession extends EventEmitter<SessionEvents> {
  private attempt = 0;
  private auth?: SqliteAuth;
  private db?: DatabaseSync;
  private readonly log: SessionLog;
  private openedAt = 0;
  private pruneTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private socket?: WASocket;
  private statusNow: SessionStatus = { state: "stopped" };
  private stopSkipping?: () => void;
  private store?: MessageStore;
  private version?: UserFacingSocketConfig["version"];

  constructor(private readonly options: SessionOptions) {
    super();
    this.log = options.log ?? { error: silent, info: silent, warn: silent };
  }

  get status(): SessionStatus {
    return this.statusNow;
  }

  /** Opens the file and connects. Without a linked phone, the status becomes "qr". */
  async start(): Promise<void> {
    if (this.db) return;
    const { file } = this.options;
    mkdirSync(dirname(file), { mode: 0o700, recursive: true });
    const db = this.db = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      db.exec("PRAGMA busy_timeout = 5000");
      this.auth = await this.openKeys(db);
      this.store = new MessageStore(db, this.options.retentionDays);
    } catch (error) {
      this.db = undefined;
      db.close();
      throw error;
    }
    this.stopSkipping = skipUnreadableRecords((id) => this.sharedKeys(id), (count) => {
      this.log.info(`Skipped ${count} chat settings that WhatsApp encrypted with an unknown key`);
    });
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), PRUNE_EVERY_MS);
    this.pruneTimer.unref();
    this.connect();
  }

  /** Disconnects and closes the file. The device stays linked. */
  async stop(): Promise<void> {
    const { db } = this;
    if (!db) return;
    clearInterval(this.pruneTimer);
    await this.disconnect();
    this.stopSkipping?.();
    this.db = this.auth = this.store = undefined;
    db.close();
    this.setStatus({ state: "stopped" });
  }

  /** Forgets the current link and shows a new QR code. Messages are kept if the same account is linked again. */
  async link(): Promise<void> {
    if (!this.db) return this.start();
    await this.disconnect();
    await this.forgetKeys();
    this.attempt = 0;
    this.connect();
  }

  /** Unlinks the device from the account, as from the phone. */
  async logout(): Promise<void> {
    const { socket } = this;
    if (!socket || this.statusNow.state !== "connected") throw new Error("WhatsApp is not connected");
    await socket.logout();
  }

  unread(options?: UnreadOptions): UnreadChat[] {
    return this.openStore().unread(options);
  }

  /** Every known chat, the most recent first. */
  chats(): ChatInfo[] {
    return this.openStore().chats();
  }

  /** Downloads the photo or the voice of a message. WhatsApp keeps them only for some weeks. */
  async media(chat: string, id: string): Promise<Buffer> {
    const media = this.openStore().media(chat, id);
    if (!media) throw new Error("This message has no photo or voice that can be downloaded");
    const { directPath, mediaKey, url } = media.source;
    const stream = await downloadContentFromMessage({ directPath, mediaKey: Buffer.from(mediaKey, "base64"), url }, media.kind,
      { options: { signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) } });
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of stream) {
      size += part.length;
      if (size > MEDIA_MAX_BYTES) throw new Error("The file is too big");
      parts.push(part);
    }
    return Buffer.concat(parts);
  }

  /** The id a chat has now, from one it had before. */
  chatId(id: string): string {
    return this.openStore().chatId(id);
  }

  private openStore(): MessageStore {
    if (!this.store) throw new Error("The WhatsApp session is not started");
    return this.store;
  }

  // --- Connection ---------------------------------------------------------------------------------------------

  private connect(): void {
    const { auth, store } = this;
    if (!auth || !store) return;
    clearTimeout(this.retryTimer);
    this.setStatus({ state: "connecting" });
    const { me } = auth.state.creds;
    if (me) store.setMe(me);

    const socket = this.socket = (this.options.makeSocket ?? makeWASocket)({
      auth: auth.state,
      logger: this.baileysLogger(),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      ...(this.version && { version: this.version })
    });
    socket.ev.process(async (events) => {
      // Events of a socket that was replaced or stopped
      if (this.socket !== socket) return;
      try {
        if (events["creds.update"]) await auth.saveCreds();
        this.ingest(events);
        if (events["connection.update"]) await this.onConnection(events["connection.update"]);
      } catch (error) {
        this.log.error(`WhatsApp session: ${(error as Error).message}`);
      }
    });
  }

  private async onConnection(update: Partial<ConnectionState>): Promise<void> {
    if (update.qr) this.setStatus({ qr: update.qr, state: "qr" });
    if (update.connection === "open") {
      this.attempt = 0;
      this.openedAt = Date.now();
      const { me } = this.auth!.state.creds;
      if (me) this.store!.setMe(me);
      this.setStatus({ state: "connected" });
      void this.nameGroups();
    }
    if (update.connection === "close") await this.onClosed(update.lastDisconnect?.error);
  }

  private async onClosed(error: (Error & { output?: { statusCode?: number } }) | undefined): Promise<void> {
    const code = error?.output?.statusCode;
    const linked = !!this.auth?.state.creds.me;
    this.socket = undefined;
    this.openedAt = 0;

    if (code === DisconnectReason.restartRequired) return this.connect(); // normal, right after the QR code
    if (code === DisconnectReason.loggedOut) {
      await this.forgetKeys();
      this.log.warn("WhatsApp was unlinked from the phone");
      return this.setStatus({ state: "logged-out" });
    }
    if (code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch) {
      this.log.error(`WhatsApp refused the session (${code}: ${error?.message})`);
      return this.setStatus({ detail: error?.message, state: "refused" });
    }
    if (!linked && code === DisconnectReason.timedOut) return this.setStatus({ state: "qr-expired" });

    const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.attempt++);
    this.setStatus({ detail: error?.message, state: "reconnecting" });
    const timer = this.retryTimer = setTimeout(async () => {
      if (code === OUTDATED) this.version = (await fetchLatestWaWebVersion()).version;
      if (this.retryTimer === timer) this.connect(); // not stopped or linked again in the meantime
    }, wait);
  }

  /** Closes the socket for good: its remaining events are ignored. */
  private async disconnect(): Promise<void> {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const { socket } = this;
    this.socket = undefined;
    this.openedAt = 0;
    // end() only closes the connection. logout() would unlink the device
    await socket?.end(undefined);
  }

  private async forgetKeys(): Promise<void> {
    const { db } = this;
    if (!db) return;
    db.exec("DELETE FROM creds; DELETE FROM signal_keys;");
    this.auth = await this.openKeys(db);
  }

  private openKeys(db: DatabaseSync): Promise<SqliteAuth> {
    // The type only knows the better-sqlite3 handle, but Baileys supports the one built into Node too
    return useSqliteAuthState({ database: db, dbPath: this.options.file } as never);
  }

  // --- Data ---------------------------------------------------------------------------------------------------

  private ingest(events: Partial<BaileysEventMap>): void {
    const catchingUp = !this.openedAt || Date.now() - this.openedAt < CATCH_UP_MS;
    let added: IncomingMessage[];
    try {
      added = this.store!.ingest(events, catchingUp);
    } catch (error) {
      this.log.error(`Could not store WhatsApp data: ${(error as Error).message}`);
      return;
    }
    for (const message of added) this.emit("message", message);
  }

  /** Groups joined after the device was linked come without a name. */
  private async nameGroups(): Promise<void> {
    const { socket } = this;
    if (!socket || !this.store?.hasUnnamedGroups()) return;
    try {
      const groups = await socket.groupFetchAllParticipating();
      if (this.socket === socket) this.ingest({ "groups.update": Object.values(groups) });
    } catch (error) {
      this.log.warn(`Could not read the group names: ${(error as Error).message}`);
    }
  }

  private prune(): void {
    try {
      this.store?.prune();
      // Baileys keeps one key per message for ever. They are only needed to read later edits
      this.db?.prepare("DELETE FROM signal_keys WHERE type = 'message-secret' AND json_extract(value, '$.timestampS') < ?")
        .run(Math.floor(Date.now() / 1000) - MESSAGE_KEY_DAYS * 86400);
    } catch (error) {
      this.log.error(`Could not remove old WhatsApp messages: ${(error as Error).message}`);
    }
  }

  /** Baileys keeps the replaced versions of a key under "id.1", "id.2" and "id.3". */
  private sharedKeys(id: string): Uint8Array[] {
    const rows = this.db?.prepare("SELECT value FROM signal_keys WHERE type = 'app-state-sync-key' AND id IN (?, ?, ?, ?)")
      .all(id, `${id}.1`, `${id}.2`, `${id}.3`) ?? [];
    return rows
      .map((row) => proto.Message.AppStateSyncKeyData.fromObject(JSON.parse(row.value as string, BufferJSON.reviver)).keyData)
      .filter((key): key is Uint8Array => !!key?.length);
  }

  private setStatus(status: SessionStatus): void {
    this.statusNow = status;
    this.emit("status", status);
  }

  /** Only what needs attention, and only the text: the details can hold private data. */
  private baileysLogger(): NonNullable<UserFacingSocketConfig["logger"]> {
    const text = (value: unknown, message?: string): string => `Baileys: ${message ?? (typeof value === "string" ? value : "unknown problem")}`;
    const logger = {
      child: () => logger,
      debug: silent,
      error: (value: unknown, message?: string) => this.log.warn(text(value, message)),
      info: silent,
      level: "warn",
      trace: silent,
      warn: silent
    };
    return logger;
  }
}
