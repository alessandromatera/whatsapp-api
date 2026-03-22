import { describe, expect, it } from "vitest";

import { normalizeEntity, normalizeMessage } from "../src/whatsapp/message-normalizer";

describe("normalizeMessage", () => {
  it("normalizes text, peer ids, and media metadata", () => {
    const normalized = normalizeMessage(
      {
        key: {
          fromMe: false,
          id: "ABC123",
          participant: "393339999999@s.whatsapp.net",
          remoteJid: "393331234567@s.whatsapp.net"
        },
        message: {
          imageMessage: {
            caption: "hi",
            contextInfo: {
              stanzaId: "PREV-1"
            },
            fileLength: 1024,
            fileName: "report.jpg",
            mimetype: "image/jpeg"
          }
        },
        messageTimestamp: 1711017000
      },
      true
    );

    expect(normalized).toEqual({
      chatId: "393331234567@s.whatsapp.net",
      date: "2024-03-21T10:30:00.000Z",
      id: "ABC123",
      media: {
        caption: "hi",
        fileName: "report.jpg",
        mimeType: "image/jpeg",
        size: 1024,
        type: "imageMessage"
      },
      messageId: "ABC123",
      outgoing: false,
      peer: {
        id: "393331234567@s.whatsapp.net",
        raw: {
          id: "393331234567@s.whatsapp.net",
          subject: undefined,
          title: undefined
        },
        ref: "393331234567@s.whatsapp.net",
        title: undefined,
        type: "user"
      },
      raw: {
        key: {
          fromMe: false,
          id: "ABC123",
          participant: "393339999999@s.whatsapp.net",
          remoteJid: "393331234567@s.whatsapp.net"
        },
        message: {
          imageMessage: {
            caption: "hi",
            contextInfo: {
              stanzaId: "PREV-1"
            },
            fileLength: 1024,
            fileName: "report.jpg",
            mimetype: "image/jpeg"
          }
        },
        messageTimestamp: 1711017000
      },
      replyToMessageId: "PREV-1",
      senderId: "393339999999@s.whatsapp.net",
      text: "hi"
    });
  });
});

describe("normalizeEntity", () => {
  it("maps chat ids into reusable peer refs", () => {
    expect(
      normalizeEntity({
        id: "393331234567-123456@g.us",
        subject: "Team Chat"
      })
    ).toEqual({
      id: "393331234567-123456@g.us",
      raw: undefined,
      ref: "393331234567-123456@g.us",
      title: "Team Chat",
      type: "group"
    });
  });
});
