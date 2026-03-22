import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it } from "vitest";

import { PersistedMessageStore } from "../src/whatsapp/message-store";

const createdFiles = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...createdFiles].map(async (filePath) => {
      await rm(filePath, { force: true });
      createdFiles.delete(filePath);
    })
  );
});

describe("PersistedMessageStore", () => {
  it("returns only the newest unread incoming messages when requested", async () => {
    const filePath = join(tmpdir(), `whatsapp-api-store-${randomUUID()}.json`);
    createdFiles.add(filePath);

    const store = new PersistedMessageStore(filePath, 20);
    await store.append([
      {
        chatId: "393331234567@s.whatsapp.net",
        date: "2024-03-21T10:00:00.000Z",
        messageId: "MSG-1",
        outgoing: false,
        text: "first"
      },
      {
        chatId: "393331234567@s.whatsapp.net",
        date: "2024-03-21T10:01:00.000Z",
        messageId: "MSG-2",
        outgoing: true,
        text: "reply"
      },
      {
        chatId: "393331234567@s.whatsapp.net",
        date: "2024-03-21T10:02:00.000Z",
        messageId: "MSG-3",
        outgoing: false,
        text: "third"
      },
      {
        chatId: "393331234567@s.whatsapp.net",
        date: "2024-03-21T10:03:00.000Z",
        messageId: "MSG-4",
        outgoing: false,
        text: "fourth"
      }
    ]);
    await store.setUnreadCount("393331234567@s.whatsapp.net", 2);

    const messages = store.getHistory("393331234567@s.whatsapp.net", {
      includeRaw: false,
      limit: 10,
      unreadOnly: true
    });

    expect(messages.map((message) => message.messageId)).toEqual(["MSG-4", "MSG-3"]);
  });

  it("applies the before cursor after computing the unread window", async () => {
    const filePath = join(tmpdir(), `whatsapp-api-store-${randomUUID()}.json`);
    createdFiles.add(filePath);

    const store = new PersistedMessageStore(filePath, 20);
    await store.append([
      {
        chatId: "393331234567@s.whatsapp.net",
        date: "2024-03-21T10:00:00.000Z",
        messageId: "MSG-1",
        outgoing: false,
        text: "first"
      },
      {
        chatId: "393331234567@s.whatsapp.net",
        date: "2024-03-21T10:01:00.000Z",
        messageId: "MSG-2",
        outgoing: false,
        text: "second"
      },
      {
        chatId: "393331234567@s.whatsapp.net",
        date: "2024-03-21T10:02:00.000Z",
        messageId: "MSG-3",
        outgoing: false,
        text: "third"
      }
    ]);
    await store.setUnreadCount("393331234567@s.whatsapp.net", 3);

    const messages = store.getHistory("393331234567@s.whatsapp.net", {
      before: "MSG-3",
      includeRaw: false,
      limit: 10,
      unreadOnly: true
    });

    expect(messages.map((message) => message.messageId)).toEqual(["MSG-2", "MSG-1"]);
  });
});
