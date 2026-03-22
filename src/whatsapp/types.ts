export type AuthState = "disconnected" | "connecting" | "awaiting_qr" | "connected" | "error";

export interface AuthStatus {
  state: AuthState;
  label: string;
  error?: string;
  qrDataUrl?: string;
  qrText?: string;
}

export interface ConnectionCredentials {
  dataDir: string;
}

export interface NormalizedPeer {
  id?: string;
  raw?: unknown;
  type?: string;
  title?: string;
  ref?: string;
}

export interface NormalizedMedia {
  caption?: string;
  fileName?: string;
  mimeType?: string;
  size?: number;
  type: string;
}

export interface NormalizedMessage {
  chatId?: string;
  date?: string;
  id?: number | string;
  media?: NormalizedMedia;
  messageId?: number | string;
  outgoing: boolean;
  peer?: NormalizedPeer;
  raw?: unknown;
  replyToMessageId?: number | string;
  senderId?: string;
  text: string;
}

export interface SendMediaInput {
  file: Buffer | string;
  fileName?: string;
  mimeType?: string;
}

export interface SendRequest {
  caption?: string;
  media?: SendMediaInput;
  peer: string | number | Record<string, unknown>;
  text?: string;
}

export interface HistoryRequest {
  before?: string;
  includeRaw: boolean;
  limit: number;
  peer: string | number | Record<string, unknown>;
  unreadOnly: boolean;
}

export interface RuntimeStatusListener {
  (status: AuthStatus): void;
}

export interface MessageStoreLike {
  append(messages: NormalizedMessage[]): Promise<void>;
  clear(): Promise<void>;
  getHistory(
    chatId: string,
    options: {
      before?: string;
      includeRaw: boolean;
      limit: number;
      unreadOnly: boolean;
    }
  ): NormalizedMessage[];
  load(): Promise<void>;
  setUnreadCount(chatId: string, unreadCount: number): Promise<void>;
}

export interface ConnectionUpdateLike {
  connection?: string;
  lastDisconnect?: {
    error?: unknown;
  };
  qr?: string;
}

export interface MessageUpsertLike {
  messages?: unknown[];
  type?: string;
}

export interface ChatLike {
  id?: unknown;
  unreadCount?: unknown;
}

export interface MessagingHistorySetLike {
  chats?: unknown[];
}

export interface ChatUnreadUpdate {
  chatId: string;
  unreadCount: number;
}

interface SocketEventMap {
  "chats.update": unknown[];
  "chats.upsert": unknown[];
  "connection.update": ConnectionUpdateLike;
  "creds.update": unknown;
  "messaging-history.set": MessagingHistorySetLike;
  "messages.upsert": MessageUpsertLike;
}

export interface SocketEventEmitterLike {
  off?<EventName extends keyof SocketEventMap>(
    eventName: EventName,
    listener: (payload: SocketEventMap[EventName]) => void
  ): void;
  on<EventName extends keyof SocketEventMap>(
    eventName: EventName,
    listener: (payload: SocketEventMap[EventName]) => void
  ): void;
}

export interface MessagingSocketLike {
  end?(error?: Error): void;
  ev: SocketEventEmitterLike;
  logout?(): Promise<void>;
  sendMessage(jid: string, content: Record<string, unknown>): Promise<unknown>;
  user?: {
    id?: string;
    name?: string;
  };
  ws?: {
    close(): void;
  };
}

export interface AuthStateBinding {
  saveCreds(): Promise<void>;
  state: Record<string, unknown>;
}

export interface SocketFactoryOptions {
  auth: Record<string, unknown>;
  dataDir: string;
}

export interface SessionControllerOptions {
  authStateFactory?(dataDir: string): Promise<AuthStateBinding>;
  clearSessionFactory?(dataDir: string): Promise<void>;
  hasSessionFactory?(dataDir: string): Promise<boolean>;
  qrCodeFactory?(qrText: string): Promise<string>;
  socketFactory?(options: SocketFactoryOptions): MessagingSocketLike | Promise<MessagingSocketLike>;
}

export interface SessionControllerLike {
  connect(credentials: ConnectionCredentials): Promise<MessagingSocketLike>;
  disconnect(options?: { clearSession?: boolean }): Promise<void>;
  getSocket(): MessagingSocketLike | undefined;
  getStatus(): AuthStatus;
  hasStoredSession(credentials?: ConnectionCredentials): Promise<boolean>;
  onChatUnread(listener: (update: ChatUnreadUpdate) => void): () => void;
  onMessage(listener: (message: NormalizedMessage) => void): () => void;
  onStatus(listener: (status: AuthStatus) => void): () => void;
  waitForState(states: AuthState[], timeoutMs?: number): Promise<AuthStatus>;
}

export interface RuntimeClientOptions extends ConnectionCredentials {
  messageStore?: MessageStoreLike;
  reconnectMaxMs: number;
  reconnectMinMs: number;
  sessionController?: SessionControllerLike;
}
