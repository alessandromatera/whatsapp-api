import { describe, expect, it, vi } from "vitest";

import { WhatsAppRuntimeClient } from "../src/whatsapp/runtime-client";
import type {
  AuthState,
  AuthStatus,
  ChatUnreadUpdate,
  ConnectionCredentials,
  MessageStoreLike,
  MessagingSocketLike,
  NormalizedMessage,
  SessionControllerLike
} from "../src/whatsapp/types";

class FakeStore implements MessageStoreLike {
  public appended: NormalizedMessage[] = [];
  public history = new Map<string, NormalizedMessage[]>();
  public lastHistoryOptions?: {
    before?: string;
    includeRaw: boolean;
    limit: number;
    unreadOnly: boolean;
  };
  public unreadCounts = new Map<string, number>();

  async append(messages: NormalizedMessage[]): Promise<void> {
    this.appended.push(...messages);
  }

  async clear(): Promise<void> {
    this.appended = [];
    this.history.clear();
    this.unreadCounts.clear();
  }

  getHistory(
    chatId: string,
    options: {
      before?: string;
      includeRaw: boolean;
      limit: number;
      unreadOnly: boolean;
    }
  ): NormalizedMessage[] {
    this.lastHistoryOptions = options;
    return this.history.get(chatId) ?? [];
  }

  async load(): Promise<void> {
    return;
  }

  async setUnreadCount(chatId: string, unreadCount: number): Promise<void> {
    this.unreadCounts.set(chatId, unreadCount);
  }
}

class DeferredStore extends FakeStore {
  private appendRelease?: () => void;
  private readonly appendReady = new Promise<void>((resolve) => {
    this.appendRelease = resolve;
  });

  override async append(messages: NormalizedMessage[]): Promise<void> {
    await this.appendReady;
    await super.append(messages);

    for (const message of messages) {
      const chatId = message.chatId ?? message.peer?.id;
      if (!chatId) {
        continue;
      }

      const history = this.history.get(chatId) ?? [];
      history.push(message);
      this.history.set(chatId, history);
    }
  }

  releaseAppend(): void {
    this.appendRelease?.();
  }
}

class FakeSocket implements MessagingSocketLike {
  public ev = {
    on: () => undefined,
    off: () => undefined
  };

  async sendMessage(jid: string, content: Record<string, unknown>): Promise<unknown> {
    return {
      key: {
        fromMe: true,
        id: "MSG-1",
        remoteJid: jid
      },
      message: "text" in content
        ? { conversation: String(content.text ?? "") }
        : {
            documentMessage: {
              caption: typeof content.caption === "string" ? content.caption : undefined,
              fileName: typeof content.fileName === "string" ? content.fileName : undefined,
              mimetype: typeof content.mimetype === "string" ? content.mimetype : undefined
            }
          },
      messageTimestamp: 1711017000
    };
  }
}

class FakeSessionController implements SessionControllerLike {
  private readonly chatUnreadListeners = new Set<(update: ChatUnreadUpdate) => void>();
  private readonly messageListeners = new Set<(message: NormalizedMessage) => void>();
  private readonly statusListeners = new Set<(status: AuthStatus) => void>();
  public connectCalls = 0;
  public lastConnectCredentials?: ConnectionCredentials;
  public lastHasStoredSessionCredentials?: ConnectionCredentials;

  constructor(
    private status: AuthStatus,
    private readonly socket: MessagingSocketLike,
    private storedSession = true
  ) {}

  async connect(credentials: ConnectionCredentials): Promise<MessagingSocketLike> {
    this.connectCalls += 1;
    this.lastConnectCredentials = credentials;
    this.status = {
      label: "Connected",
      state: "connected"
    };
    this.emitStatus(this.status);
    return this.socket;
  }

  async disconnect(): Promise<void> {
    this.status = {
      label: "Disconnected",
      state: "disconnected"
    };
    this.emitStatus(this.status);
  }

  emitMessage(message: NormalizedMessage): void {
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }

  emitChatUnread(update: ChatUnreadUpdate): void {
    for (const listener of this.chatUnreadListeners) {
      listener(update);
    }
  }

  emitStatus(status: AuthStatus): void {
    this.status = { ...status };
    for (const listener of this.statusListeners) {
      listener({ ...status });
    }
  }

  getSocket(): MessagingSocketLike | undefined {
    return this.socket;
  }

  getStatus(): AuthStatus {
    return { ...this.status };
  }

  async hasStoredSession(credentials?: ConnectionCredentials): Promise<boolean> {
    this.lastHasStoredSessionCredentials = credentials;
    return this.storedSession;
  }

  onChatUnread(listener: (update: ChatUnreadUpdate) => void): () => void {
    this.chatUnreadListeners.add(listener);
    return () => {
      this.chatUnreadListeners.delete(listener);
    };
  }

  onMessage(listener: (message: NormalizedMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onStatus(listener: (status: AuthStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  waitForState(states: AuthState[]): Promise<AuthStatus> {
    return Promise.resolve(states.includes(this.status.state) ? this.getStatus() : this.getStatus());
  }
}

describe("WhatsAppRuntimeClient", () => {
  it("keeps the WhatsApp client context when reading history", async () => {
    const store = new FakeStore();
    store.history.set("393331234567@s.whatsapp.net", [
      {
        chatId: "393331234567@s.whatsapp.net",
        messageId: "HISTORY-1",
        outgoing: false,
        peer: {
          id: "393331234567@s.whatsapp.net",
          ref: "393331234567@s.whatsapp.net",
          type: "user"
        },
        text: "history item"
      }
    ]);

    const runtime = new WhatsAppRuntimeClient({
      dataDir: "/tmp/whatsapp-runtime",
      messageStore: store,
      reconnectMaxMs: 30000,
      reconnectMinMs: 2000,
      sessionController: new FakeSessionController(
        {
          label: "Connected",
          state: "connected"
        },
        new FakeSocket()
      )
    });

    const messages = await runtime.getHistory({
      includeRaw: false,
      limit: 10,
      peer: "393331234567",
      unreadOnly: true
    });

    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe("history item");
    expect(messages[0]?.peer?.id).toBe("393331234567@s.whatsapp.net");
    expect(store.lastHistoryOptions).toEqual({
      before: undefined,
      includeRaw: false,
      limit: 10,
      unreadOnly: true
    });
  });

  it("waits for pending store sync before reading history", async () => {
    const store = new DeferredStore();
    const sessionController = new FakeSessionController(
      {
        label: "Connected",
        state: "connected"
      },
      new FakeSocket()
    );

    const runtime = new WhatsAppRuntimeClient({
      dataDir: "/tmp/whatsapp-runtime",
      messageStore: store,
      reconnectMaxMs: 30000,
      reconnectMinMs: 2000,
      sessionController
    });

    sessionController.emitMessage({
      chatId: "393331234567@s.whatsapp.net",
      messageId: "LIVE-1",
      outgoing: false,
      peer: {
        id: "393331234567@s.whatsapp.net",
        ref: "393331234567@s.whatsapp.net",
        type: "user"
      },
      text: "live item"
    });

    let resolved = false;
    const historyPromise = runtime
      .getHistory({
        includeRaw: false,
        limit: 10,
        peer: "393331234567",
        unreadOnly: false
      })
      .then((messages) => {
        resolved = true;
        return messages;
      });

    await Promise.resolve();
    expect(resolved).toBe(false);

    store.releaseAppend();

    const messages = await historyPromise;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.messageId).toBe("LIVE-1");
  });

  it("sends text through the connected WhatsApp socket", async () => {
    const store = new FakeStore();
    const runtime = new WhatsAppRuntimeClient({
      dataDir: "/tmp/whatsapp-runtime",
      messageStore: store,
      reconnectMaxMs: 30000,
      reconnectMinMs: 2000,
      sessionController: new FakeSessionController(
        {
          label: "Connected",
          state: "connected"
        },
        new FakeSocket()
      )
    });

    const message = await runtime.send({
      peer: "393331234567",
      text: "hello"
    });

    expect(message.text).toBe("hello");
    expect(message.outgoing).toBe(true);
    expect(message.peer?.id).toBe("393331234567@s.whatsapp.net");
    expect(store.appended).toHaveLength(1);
  });

  it("reuses the stored session automatically on startup", async () => {
    const store = new FakeStore();
    const sessionController = new FakeSessionController(
      {
        label: "Disconnected",
        state: "disconnected"
      },
      new FakeSocket(),
      true
    );

    const runtime = new WhatsAppRuntimeClient({
      dataDir: "/tmp/whatsapp-runtime",
      messageStore: store,
      reconnectMaxMs: 30000,
      reconnectMinMs: 2000,
      sessionController
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(sessionController.lastHasStoredSessionCredentials).toEqual({
      dataDir: "/tmp/whatsapp-runtime"
    });
    expect(sessionController.lastConnectCredentials).toEqual({
      dataDir: "/tmp/whatsapp-runtime"
    });
    expect(sessionController.connectCalls).toBe(1);
    expect(runtime.getStatus().state).toBe("connected");
  });

  it("retries a fresh login flow after an error even without a stored session", async () => {
    vi.useFakeTimers();

    try {
      const store = new FakeStore();
      const sessionController = new FakeSessionController(
        {
          label: "Disconnected",
          state: "disconnected"
        },
        new FakeSocket(),
        false
      );

      const runtime = new WhatsAppRuntimeClient({
        dataDir: "/tmp/whatsapp-runtime",
        messageStore: store,
        reconnectMaxMs: 250,
        reconnectMinMs: 250,
        sessionController
      });

      await Promise.resolve();

      sessionController.emitStatus({
        error: "Connection Failure",
        label: "Error: Connection Failure",
        state: "error"
      });

      await vi.advanceTimersByTimeAsync(250);

      expect(sessionController.connectCalls).toBe(1);
      expect(runtime.getStatus()).toEqual({
        error: undefined,
        label: "Connected",
        qrDataUrl: undefined,
        qrText: undefined,
        state: "connected"
      });

      await runtime.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists unread chat counters received from the session controller", async () => {
    const store = new FakeStore();
    const sessionController = new FakeSessionController(
      {
        label: "Connected",
        state: "connected"
      },
      new FakeSocket()
    );

    const runtime = new WhatsAppRuntimeClient({
      dataDir: "/tmp/whatsapp-runtime",
      messageStore: store,
      reconnectMaxMs: 30000,
      reconnectMinMs: 2000,
      sessionController
    });

    sessionController.emitChatUnread({
      chatId: "393331234567@s.whatsapp.net",
      unreadCount: 4
    });
    await runtime.getHistory({
      includeRaw: false,
      limit: 1,
      peer: "393331234567",
      unreadOnly: false
    });

    expect(store.unreadCounts.get("393331234567@s.whatsapp.net")).toBe(4);
  });

  it("tracks unread chats for consumers of the runtime client", async () => {
    const store = new FakeStore();
    const sessionController = new FakeSessionController(
      {
        label: "Connected",
        state: "connected"
      },
      new FakeSocket()
    );
    const runtime = new WhatsAppRuntimeClient({
      dataDir: "/tmp/whatsapp-runtime",
      messageStore: store,
      reconnectMaxMs: 30000,
      reconnectMinMs: 2000,
      sessionController
    });
    const unreadUpdates: ChatUnreadUpdate[] = [];

    const removeUnreadListener = runtime.onChatUnread((update) => {
      unreadUpdates.push(update);
    });

    sessionController.emitChatUnread({
      chatId: "393331234567@s.whatsapp.net",
      unreadCount: 2
    });
    await Promise.resolve();

    expect(unreadUpdates).toEqual([
      {
        chatId: "393331234567@s.whatsapp.net",
        unreadCount: 2
      }
    ]);
    expect(runtime.getUnreadChats()).toEqual([
      {
        chatId: "393331234567@s.whatsapp.net",
        unreadCount: 2
      }
    ]);

    sessionController.emitChatUnread({
      chatId: "393331234567@s.whatsapp.net",
      unreadCount: 0
    });
    await Promise.resolve();

    expect(runtime.getUnreadChats()).toEqual([]);
    removeUnreadListener();
  });
});
