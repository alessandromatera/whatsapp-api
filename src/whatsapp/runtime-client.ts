import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { nextBackoffDelay } from "../lib/backoff";
import { PersistedMessageStore } from "./message-store";
import { normalizeMessage } from "./message-normalizer";
import { SessionController } from "./session-controller";
import type {
  AuthState,
  AuthStatus,
  ChatUnreadUpdate,
  HistoryRequest,
  MessageStoreLike,
  NormalizedMessage,
  RuntimeClientOptions,
  RuntimeStatusListener,
  SendRequest,
  SessionControllerLike
} from "./types";
import { formatError, guessMimeType, peerInputFromValue } from "./utils";

interface RuntimeEvents {
  chatUnread: [ChatUnreadUpdate];
  message: [NormalizedMessage];
  status: [AuthStatus];
}

type RuntimeEventName = keyof RuntimeEvents;

class TypedEmitter {
  private readonly emitter = new EventEmitter();

  emit<EventName extends RuntimeEventName>(eventName: EventName, ...payload: RuntimeEvents[EventName]): void {
    this.emitter.emit(eventName, ...payload);
  }

  on<EventName extends RuntimeEventName>(eventName: EventName, listener: (...payload: RuntimeEvents[EventName]) => void): () => void {
    this.emitter.on(eventName, listener);
    return () => {
      this.emitter.off(eventName, listener);
    };
  }
}

function detectMediaKind(mimeType?: string, fileName?: string): "audio" | "document" | "image" | "video" {
  const normalizedMime = mimeType ?? guessMimeType(fileName);

  if (normalizedMime?.startsWith("image/")) {
    return "image";
  }

  if (normalizedMime?.startsWith("video/")) {
    return "video";
  }

  if (normalizedMime?.startsWith("audio/")) {
    return "audio";
  }

  return "document";
}

async function resolveMediaInput(media: NonNullable<SendRequest["media"]>): Promise<{
  data: Buffer;
  fileName: string;
  mimeType?: string;
}> {
  if (Buffer.isBuffer(media.file)) {
    return {
      data: media.file,
      fileName: media.fileName ?? "whatsapp-upload.bin",
      mimeType: media.mimeType ?? guessMimeType(media.fileName)
    };
  }

  const filePath = media.file;
  return {
    data: await readFile(filePath),
    fileName: media.fileName ?? basename(filePath),
    mimeType: media.mimeType ?? guessMimeType(media.fileName ?? basename(filePath))
  };
}

export class WhatsAppRuntimeClient {
  private readonly events = new TypedEmitter();
  private manualDisconnect = false;
  private readonly messageStore: MessageStoreLike;
  private readonly ready: Promise<void>;
  private reconnectAttempt = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private readonly sessionController: SessionControllerLike;
  private shuttingDown = false;
  private storeSync: Promise<void> = Promise.resolve();
  private readonly unreadCounts = new Map<string, number>();

  constructor(private readonly options: RuntimeClientOptions) {
    this.messageStore = options.messageStore ?? new PersistedMessageStore(join(options.dataDir, "messages.json"));
    this.ready = this.messageStore.load();
    this.sessionController = options.sessionController ?? new SessionController();

    this.sessionController.onMessage((message) => {
      void this.queueStoreSync(() => this.messageStore.append([message]));
      this.events.emit("message", message);
    });

    this.sessionController.onChatUnread((update) => {
      if (update.unreadCount > 0) {
        this.unreadCounts.set(update.chatId, update.unreadCount);
      } else {
        this.unreadCounts.delete(update.chatId);
      }

      void this.queueStoreSync(() => this.messageStore.setUnreadCount(update.chatId, update.unreadCount));
      this.events.emit("chatUnread", update);
    });

    this.sessionController.onStatus((status) => {
      this.events.emit("status", status);

      if (status.state === "connected") {
        this.reconnectAttempt = 0;
      }

      if (status.state === "error" && !this.manualDisconnect) {
        this.scheduleReconnect();
      }
    });

    void this.start();
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    this.clearReconnectTimer();
    await this.ready;
    await this.flushStoreSync();
    await this.sessionController.disconnect();
  }

  async disconnect(options: { clearSession?: boolean } = {}): Promise<void> {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    await this.ready;
    await this.flushStoreSync();
    await this.sessionController.disconnect(options);

    if (options.clearSession) {
      await this.messageStore.clear();
      this.unreadCounts.clear();
    }
  }

  async getHistory(request: HistoryRequest): Promise<NormalizedMessage[]> {
    await this.ready;
    await this.flushStoreSync();
    const peer = peerInputFromValue(request.peer);
    return this.messageStore.getHistory(peer, {
      before: request.before,
      includeRaw: request.includeRaw,
      limit: request.limit,
      unreadOnly: request.unreadOnly
    });
  }

  getStatus(): AuthStatus {
    return this.sessionController.getStatus();
  }

  getUnreadChats(): ChatUnreadUpdate[] {
    return [...this.unreadCounts.entries()].map(([chatId, unreadCount]) => ({
      chatId,
      unreadCount
    }));
  }

  onChatUnread(listener: (update: ChatUnreadUpdate) => void): () => void {
    return this.events.on("chatUnread", listener);
  }

  onMessage(listener: (message: NormalizedMessage) => void): () => void {
    return this.events.on("message", listener);
  }

  onStatus(listener: RuntimeStatusListener): () => void {
    const unsubscribe = this.events.on("status", listener);
    listener(this.getStatus());
    return unsubscribe;
  }

  async send(request: SendRequest): Promise<NormalizedMessage> {
    await this.ready;
    const socket = await this.ensureConnectedSocket();
    const peer = peerInputFromValue(request.peer);

    const mediaRequest = request.media;
    const content = mediaRequest
      ? await (async () => {
          const media = await resolveMediaInput(mediaRequest);
          const mediaKind = detectMediaKind(media.mimeType, media.fileName);

          if (mediaKind === "image") {
            return {
              caption: request.caption,
              image: media.data,
              mimetype: media.mimeType
            };
          }

          if (mediaKind === "video") {
            return {
              caption: request.caption,
              mimetype: media.mimeType,
              video: media.data
            };
          }

          if (mediaKind === "audio") {
            return {
              audio: media.data,
              mimetype: media.mimeType
            };
          }

          return {
            caption: request.caption,
            document: media.data,
            fileName: media.fileName,
            mimetype: media.mimeType
          };
        })()
      : {
          text: request.text ?? ""
        };

    const response = await socket.sendMessage(peer, content);
    const normalized = normalizeMessage(response, true);
    await this.queueStoreSync(() => this.messageStore.append([normalized]));
    return normalized;
  }

  async start(options: { force?: boolean } = {}): Promise<AuthStatus> {
    await this.ready;
    this.manualDisconnect = false;
    this.clearReconnectTimer();

    const currentStatus = this.getStatus();
    if (["awaiting_qr", "connected", "connecting"].includes(currentStatus.state)) {
      return currentStatus;
    }

    if (!options.force && !(await this.hasStoredSession())) {
      return currentStatus;
    }

    await this.sessionController.connect({
      dataDir: this.options.dataDir
    });

    return this.waitForStatus(["awaiting_qr", "connected", "error"], 5000);
  }

  async testConnection(): Promise<AuthStatus> {
    await this.ready;

    const currentStatus = this.getStatus();
    if (currentStatus.state === "connected") {
      return currentStatus;
    }

    if (!(await this.hasStoredSession())) {
      throw new Error("No stored WhatsApp session. Use Connect to scan a QR code.");
    }

    await this.start();
    return this.waitForStatus(["awaiting_qr", "connected", "error"], 5000);
  }

  waitForStatus(states: AuthState[], timeoutMs = 1000): Promise<AuthStatus> {
    return this.sessionController.waitForState(states, timeoutMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private async flushStoreSync(): Promise<void> {
    await this.storeSync;
  }

  private async queueStoreSync(task: () => Promise<void>): Promise<void> {
    const nextSync = this.storeSync.catch(() => undefined).then(task);
    this.storeSync = nextSync.catch(() => undefined);
    await nextSync;
  }

  private async ensureConnectedSocket() {
    if (this.getStatus().state !== "connected") {
      if (!(await this.hasStoredSession())) {
        throw new Error("No stored WhatsApp session. Use Connect to scan a QR code.");
      }

      await this.start();
      const status = await this.waitForStatus(["awaiting_qr", "connected", "error"], 5000);
      if (status.state !== "connected") {
        if (status.state === "awaiting_qr") {
          throw new Error("WhatsApp is waiting for a QR scan.");
        }

        throw new Error(status.error ?? "WhatsApp is not connected.");
      }
    }

    const socket = this.sessionController.getSocket();
    if (!socket) {
      throw new Error("WhatsApp socket is unavailable.");
    }

    return socket;
  }

  private hasStoredSession(): Promise<boolean> {
    return this.sessionController.hasStoredSession({
      dataDir: this.options.dataDir
    });
  }

  private scheduleReconnect(): void {
    if (this.shuttingDown || this.manualDisconnect || this.reconnectTimer) {
      return;
    }

    const delay = nextBackoffDelay(this.reconnectAttempt, this.options.reconnectMinMs, this.options.reconnectMaxMs);
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.start({ force: true })
        .then((status) => {
          if (status.state === "error") {
            this.scheduleReconnect();
          }
        })
        .catch(() => {
          this.scheduleReconnect();
        });
    }, delay);
  }
}
