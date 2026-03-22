import { EventEmitter } from "node:events";
import { access, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import makeWASocket, { Browsers, fetchLatestWaWebVersion, useMultiFileAuthState } from "@whiskeysockets/baileys";
import QRCode from "qrcode";

import { normalizeMessage } from "./message-normalizer";
import type {
  AuthState,
  AuthStateBinding,
  AuthStatus,
  ChatLike,
  ChatUnreadUpdate,
  ConnectionCredentials,
  ConnectionUpdateLike,
  MessagingHistorySetLike,
  MessageUpsertLike,
  MessagingSocketLike,
  SessionControllerOptions
} from "./types";
import { formatError, statusLabel } from "./utils";

async function defaultAuthStateFactory(dataDir: string): Promise<AuthStateBinding> {
  const authDir = join(dataDir, "auth");
  await mkdir(authDir, { recursive: true });

  const { saveCreds, state } = await useMultiFileAuthState(authDir);
  return {
    saveCreds,
    state: state as unknown as Record<string, unknown>
  };
}

async function defaultQrCodeFactory(qrText: string): Promise<string> {
  return QRCode.toDataURL(qrText, {
    margin: 1,
    width: 240
  });
}

async function defaultHasSessionFactory(dataDir: string): Promise<boolean> {
  try {
    await access(join(dataDir, "auth", "creds.json"));
    return true;
  } catch {
    return false;
  }
}

async function defaultClearSessionFactory(dataDir: string): Promise<void> {
  await rm(join(dataDir, "auth"), { force: true, recursive: true });
}

let waWebVersionPromise: Promise<[number, number, number] | undefined> | undefined;

async function resolveWaWebVersion(): Promise<[number, number, number] | undefined> {
  waWebVersionPromise ??= fetchLatestWaWebVersion({
    timeout: 10000
  })
    .then((result) => {
      const { version } = result;
      if (!Array.isArray(version) || version.length !== 3) {
        return undefined;
      }

      const normalizedVersion = version.map((part) => Number(part));
      return normalizedVersion.every((part) => Number.isFinite(part)) ? (normalizedVersion as [number, number, number]) : undefined;
    })
    .catch(() => undefined);

  return waWebVersionPromise;
}

async function defaultSocketFactory(options: { auth: Record<string, unknown>; dataDir: string }): Promise<MessagingSocketLike> {
  const version = await resolveWaWebVersion();
  return makeWASocket({
    auth: options.auth as any,
    browser: Browsers.macOS("Node-RED"),
    markOnlineOnConnect: false,
    printQRInTerminal: false,
    syncFullHistory: false,
    ...(version ? { version } : {})
  }) as unknown as MessagingSocketLike;
}

export class SessionController {
  private connectPromise?: Promise<MessagingSocketLike>;
  private currentCredentials?: ConnectionCredentials;
  private readonly events = new EventEmitter();
  private socket?: MessagingSocketLike;
  private socketCleanup?: () => void;
  private status: AuthStatus = {
    label: "Disconnected",
    state: "disconnected"
  };

  constructor(private readonly options: SessionControllerOptions = {}) {}

  async connect(credentials: ConnectionCredentials): Promise<MessagingSocketLike> {
    this.currentCredentials = credentials;

    if (this.socket && ["awaiting_qr", "connected", "connecting"].includes(this.status.state)) {
      return this.socket;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.doConnect(credentials).finally(() => {
      this.connectPromise = undefined;
    });

    return this.connectPromise;
  }

  async disconnect(options: { clearSession?: boolean } = {}): Promise<void> {
    await this.closeSocket(Boolean(options.clearSession));

    if (options.clearSession && this.currentCredentials) {
      const clearSessionFactory = this.options.clearSessionFactory ?? defaultClearSessionFactory;
      await clearSessionFactory(this.currentCredentials.dataDir);
    }

    this.updateStatus("disconnected");
  }

  getSocket(): MessagingSocketLike | undefined {
    return this.socket;
  }

  getStatus(): AuthStatus {
    return { ...this.status };
  }

  async hasStoredSession(credentials?: ConnectionCredentials): Promise<boolean> {
    if (credentials) {
      this.currentCredentials = credentials;
    }

    if (!this.currentCredentials) {
      return false;
    }

    const hasSessionFactory = this.options.hasSessionFactory ?? defaultHasSessionFactory;
    return hasSessionFactory(this.currentCredentials.dataDir);
  }

  onChatUnread(listener: (update: ChatUnreadUpdate) => void): () => void {
    this.events.on("chat.unread", listener);
    return () => {
      this.events.off("chat.unread", listener);
    };
  }

  onMessage(listener: (message: ReturnType<typeof normalizeMessage>) => void): () => void {
    this.events.on("message", listener);
    return () => {
      this.events.off("message", listener);
    };
  }

  onStatus(listener: (status: AuthStatus) => void): () => void {
    this.events.on("status", listener);
    listener(this.getStatus());

    return () => {
      this.events.off("status", listener);
    };
  }

  async waitForState(states: AuthState[], timeoutMs = 1000): Promise<AuthStatus> {
    if (states.includes(this.status.state)) {
      return this.getStatus();
    }

    return new Promise<AuthStatus>((resolve) => {
      const timeout = setTimeout(() => {
        cleanup();
        resolve(this.getStatus());
      }, timeoutMs);

      const listener = (status: AuthStatus) => {
        if (!states.includes(status.state)) {
          return;
        }

        cleanup();
        resolve({ ...status });
      };

      const cleanup = () => {
        clearTimeout(timeout);
        this.events.off("status", listener);
      };

      this.events.on("status", listener);
    });
  }

  private async doConnect(credentials: ConnectionCredentials): Promise<MessagingSocketLike> {
    await mkdir(credentials.dataDir, { recursive: true });
    await this.closeSocket(false);

    try {
      const authStateFactory = this.options.authStateFactory ?? defaultAuthStateFactory;
      const authState = await authStateFactory(credentials.dataDir);
      const socketFactory = this.options.socketFactory ?? defaultSocketFactory;
      const socket = await socketFactory({
        auth: authState.state,
        dataDir: credentials.dataDir
      });

      this.socket = socket;
      this.bindSocket(socket, authState);
      this.updateStatus("connecting");
      return socket;
    } catch (error) {
      this.updateStatus("error", formatError(error));
      throw error;
    }
  }

  private bindSocket(socket: MessagingSocketLike, authState: AuthStateBinding): void {
    const onConnectionUpdate = (update: ConnectionUpdateLike) => {
      void this.handleConnectionUpdate(socket, update);
    };
    const onCredsUpdate = () => {
      void authState.saveCreds().catch((error) => {
        this.updateStatus("error", formatError(error));
      });
    };
    const onMessagesUpsert = (payload: MessageUpsertLike) => {
      if (this.socket !== socket || !Array.isArray(payload.messages)) {
        return;
      }

      for (const message of payload.messages) {
        this.events.emit("message", normalizeMessage(message, true));
      }
    };
    const onMessagingHistorySet = (payload: MessagingHistorySetLike) => {
      if (this.socket !== socket || !Array.isArray(payload.chats)) {
        return;
      }

      this.emitUnreadUpdates(payload.chats);
    };
    const onChatsChanged = (payload: unknown[]) => {
      if (this.socket !== socket || !Array.isArray(payload)) {
        return;
      }

      this.emitUnreadUpdates(payload);
    };

    socket.ev.on("chats.update", onChatsChanged);
    socket.ev.on("chats.upsert", onChatsChanged);
    socket.ev.on("connection.update", onConnectionUpdate);
    socket.ev.on("creds.update", onCredsUpdate);
    socket.ev.on("messaging-history.set", onMessagingHistorySet);
    socket.ev.on("messages.upsert", onMessagesUpsert);

    this.socketCleanup = () => {
      socket.ev.off?.("chats.update", onChatsChanged);
      socket.ev.off?.("chats.upsert", onChatsChanged);
      socket.ev.off?.("connection.update", onConnectionUpdate);
      socket.ev.off?.("creds.update", onCredsUpdate);
      socket.ev.off?.("messaging-history.set", onMessagingHistorySet);
      socket.ev.off?.("messages.upsert", onMessagesUpsert);
    };
  }

  private async closeSocket(logout: boolean): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;

    if (this.socketCleanup) {
      this.socketCleanup();
      this.socketCleanup = undefined;
    }

    if (!socket) {
      return;
    }

    if (logout) {
      try {
        await socket.logout?.();
      } catch {
        // Best-effort logout before clearing local auth state.
      }
    }

    try {
      socket.end?.();
    } catch {
      // Best-effort close.
    }

    try {
      socket.ws?.close();
    } catch {
      // Best-effort close.
    }
  }

  private async handleConnectionUpdate(socket: MessagingSocketLike, update: ConnectionUpdateLike): Promise<void> {
    if (this.socket !== socket) {
      return;
    }

    if (update.connection === "open") {
      this.updateStatus("connected");
      return;
    }

    if (typeof update.qr === "string" && update.qr.trim()) {
      const qrCodeFactory = this.options.qrCodeFactory ?? defaultQrCodeFactory;
      const qrDataUrl = await qrCodeFactory(update.qr);

      if (this.socket !== socket) {
        return;
      }

      this.updateStatus("awaiting_qr", undefined, {
        qrDataUrl,
        qrText: update.qr
      });
      return;
    }

    if (update.connection === "connecting" && this.status.state !== "awaiting_qr") {
      this.updateStatus("connecting");
      return;
    }

    if (update.connection === "close") {
      await this.closeSocket(false);
      const hasStoredSession = await this.hasStoredSession();
      const disconnectError = update.lastDisconnect?.error ? formatError(update.lastDisconnect.error) : undefined;

      if (!hasStoredSession && !disconnectError) {
        this.updateStatus("disconnected");
        return;
      }

      this.updateStatus("error", disconnectError ?? "WhatsApp connection closed.");
    }
  }

  private updateStatus(
    state: AuthState,
    error?: string,
    details?: {
      qrDataUrl?: string;
      qrText?: string;
    }
  ): void {
    this.status = {
      error,
      label: statusLabel(state, error),
      qrDataUrl: details?.qrDataUrl,
      qrText: details?.qrText,
      state
    };

    this.events.emit("status", this.getStatus());
  }

  private emitUnreadUpdates(chats: unknown[]): void {
    for (const chat of chats) {
      const update = normalizeChatUnreadUpdate(chat);
      if (!update) {
        continue;
      }

      this.events.emit("chat.unread", update);
    }
  }
}

function normalizeChatUnreadUpdate(chat: unknown): ChatUnreadUpdate | undefined {
  if (!chat || typeof chat !== "object") {
    return undefined;
  }

  const chatLike = chat as ChatLike;
  const chatId = typeof chatLike.id === "string" ? chatLike.id.trim() : "";
  if (!chatId || chatLike.unreadCount === undefined) {
    return undefined;
  }

  if (chatLike.unreadCount === null) {
    return {
      chatId,
      unreadCount: 0
    };
  }

  const unreadCount = Number(chatLike.unreadCount);
  if (!Number.isFinite(unreadCount)) {
    return undefined;
  }

  return {
    chatId,
    unreadCount: Math.max(Math.trunc(unreadCount), 0)
  };
}
