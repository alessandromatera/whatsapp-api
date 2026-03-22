import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { MessageStoreLike, NormalizedMessage } from "./types";
import { stripRawFromMessage } from "./utils";

interface PersistedChatSnapshot {
  messages: NormalizedMessage[];
  unreadCount?: number;
}

interface MessageStoreSnapshot {
  chats: Record<string, NormalizedMessage[] | PersistedChatSnapshot>;
}

interface PersistedChatState {
  messages: NormalizedMessage[];
  unreadCount: number;
}

export class PersistedMessageStore implements MessageStoreLike {
  private readonly chats = new Map<string, PersistedChatState>();
  private loaded = false;
  private writePromise: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly maxMessagesPerChat = 500
  ) {}

  async load(): Promise<void> {
    if (this.loaded) {
      return;
    }

    this.loaded = true;

    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as MessageStoreSnapshot;
      for (const [chatId, value] of Object.entries(parsed.chats ?? {})) {
        if (Array.isArray(value)) {
          this.chats.set(chatId, {
            messages: value,
            unreadCount: 0
          });
          continue;
        }

        const snapshot = (value ?? {}) as PersistedChatSnapshot;
        this.chats.set(chatId, {
          messages: Array.isArray(snapshot.messages) ? snapshot.messages : [],
          unreadCount: normalizeUnreadCount(snapshot.unreadCount)
        });
      }
    } catch {
      // Missing or invalid store snapshots are treated as an empty history cache.
    }
  }

  async append(messages: NormalizedMessage[]): Promise<void> {
    await this.load();

    for (const message of messages) {
      const chatId = message.chatId ?? message.peer?.id;
      const messageId = message.messageId ?? message.id;
      if (!chatId || messageId === undefined) {
        continue;
      }

      const chatState = this.chats.get(chatId) ?? {
        messages: [],
        unreadCount: 0
      };
      const chatMessages = chatState.messages;
      const serializedId = String(messageId);
      const existingIndex = chatMessages.findIndex((item) => String(item.messageId ?? item.id) === serializedId);

      if (existingIndex >= 0) {
        chatMessages[existingIndex] = message;
      } else {
        chatMessages.push(message);
      }

      chatMessages.sort((left, right) => {
        const leftDate = left.date ? Date.parse(left.date) : 0;
        const rightDate = right.date ? Date.parse(right.date) : 0;
        return leftDate - rightDate;
      });

      this.chats.set(chatId, {
        ...chatState,
        messages: chatMessages.slice(-this.maxMessagesPerChat)
      });
    }

    await this.persist();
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
    const chatState = this.chats.get(chatId) ?? {
      messages: [],
      unreadCount: 0
    };
    const messages = [...chatState.messages];
    const beforeIndex = options.before
      ? messages.findIndex((message) => String(message.messageId ?? message.id) === options.before)
      : -1;
    const boundedMessages = beforeIndex >= 0 ? messages.slice(0, beforeIndex) : messages;
    const selected = options.unreadOnly
      ? filterUnreadMessages(boundedMessages, chatState.unreadCount).slice(-options.limit).reverse()
      : boundedMessages.slice(-options.limit).reverse();

    if (options.includeRaw) {
      return selected;
    }

    return selected.map((message) => stripRawFromMessage(message));
  }

  async setUnreadCount(chatId: string, unreadCount: number): Promise<void> {
    await this.load();

    const normalizedUnreadCount = normalizeUnreadCount(unreadCount);
    const chatState = this.chats.get(chatId) ?? {
      messages: [],
      unreadCount: 0
    };

    if (chatState.unreadCount === normalizedUnreadCount) {
      return;
    }

    this.chats.set(chatId, {
      ...chatState,
      unreadCount: normalizedUnreadCount
    });
    await this.persist();
  }

  async clear(): Promise<void> {
    this.chats.clear();
    this.loaded = true;
    await rm(this.filePath, { force: true });
  }

  private async persist(): Promise<void> {
    const snapshot: MessageStoreSnapshot = {
      chats: Object.fromEntries(
        [...this.chats.entries()].map(([chatId, chatState]) => [
          chatId,
          {
            messages: chatState.messages,
            unreadCount: chatState.unreadCount
          }
        ])
      )
    };

    this.writePromise = this.writePromise.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(this.filePath, JSON.stringify(snapshot, null, 2), "utf8");
    });

    await this.writePromise;
  }
}

function filterUnreadMessages(messages: NormalizedMessage[], unreadCount: number): NormalizedMessage[] {
  if (unreadCount <= 0) {
    return [];
  }

  const unreadMessageIds = new Set<string>();
  let remainingUnread = unreadCount;

  for (let index = messages.length - 1; index >= 0 && remainingUnread > 0; index -= 1) {
    const message = messages[index];
    const messageId = message.messageId ?? message.id;

    if (message.outgoing || messageId === undefined) {
      continue;
    }

    unreadMessageIds.add(String(messageId));
    remainingUnread -= 1;
  }

  return messages.filter((message) => {
    const messageId = message.messageId ?? message.id;
    return messageId !== undefined && unreadMessageIds.has(String(messageId));
  });
}

function normalizeUnreadCount(value: unknown): number {
  if (value === null) {
    return 0;
  }

  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return 0;
  }

  return Math.max(Math.trunc(numericValue), 0);
}
