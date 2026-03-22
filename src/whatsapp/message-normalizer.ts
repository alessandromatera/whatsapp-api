import type { NormalizedMedia, NormalizedMessage, NormalizedPeer } from "./types";
import {
  normalizeJid,
  normalizePeer,
  safeRaw,
  timestampToISOString,
  toSerializableId
} from "./utils";

function unwrapMessageContent(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") {
    return {};
  }

  const record = value as Record<string, unknown>;
  const wrapperKeys = [
    "deviceSentMessage",
    "documentWithCaptionMessage",
    "editedMessage",
    "ephemeralMessage",
    "viewOnceMessage",
    "viewOnceMessageV2",
    "viewOnceMessageV2Extension"
  ];

  for (const key of wrapperKeys) {
    const nested = record[key];
    if (!nested || typeof nested !== "object") {
      continue;
    }

    const nestedRecord = nested as Record<string, unknown>;
    if ("message" in nestedRecord) {
      return unwrapMessageContent(nestedRecord.message);
    }
  }

  return record;
}

function detectMessageVariant(content: Record<string, unknown>): { type: string; payload: Record<string, unknown> } | undefined {
  if (typeof content.conversation === "string") {
    return {
      payload: { text: content.conversation },
      type: "conversation"
    };
  }

  const variantKeys = [
    "audioMessage",
    "buttonsResponseMessage",
    "contactMessage",
    "contactsArrayMessage",
    "documentMessage",
    "extendedTextMessage",
    "imageMessage",
    "listResponseMessage",
    "locationMessage",
    "reactionMessage",
    "stickerMessage",
    "templateButtonReplyMessage",
    "videoMessage"
  ];

  for (const key of variantKeys) {
    if (!(key in content) || typeof content[key] !== "object" || content[key] === null) {
      continue;
    }

    return {
      payload: content[key] as Record<string, unknown>,
      type: key
    };
  }

  return undefined;
}

function extractText(content: Record<string, unknown>, variant?: { type: string; payload: Record<string, unknown> }): string {
  if (typeof content.conversation === "string") {
    return content.conversation;
  }

  if (!variant) {
    return "";
  }

  const payload = variant.payload;

  switch (variant.type) {
    case "extendedTextMessage":
      return typeof payload.text === "string" ? payload.text : "";
    case "imageMessage":
    case "videoMessage":
    case "documentMessage":
      return typeof payload.caption === "string" ? payload.caption : "";
    case "buttonsResponseMessage":
      return typeof payload.selectedDisplayText === "string"
        ? payload.selectedDisplayText
        : typeof payload.selectedButtonId === "string"
          ? payload.selectedButtonId
          : "";
    case "listResponseMessage":
      if (typeof payload.title === "string") {
        return payload.title;
      }

      if (payload.singleSelectReply && typeof payload.singleSelectReply === "object") {
        const selectedRowId = (payload.singleSelectReply as Record<string, unknown>).selectedRowId;
        return typeof selectedRowId === "string" ? selectedRowId : "";
      }

      return "";
    case "templateButtonReplyMessage":
      return typeof payload.selectedDisplayText === "string"
        ? payload.selectedDisplayText
        : typeof payload.selectedId === "string"
          ? payload.selectedId
          : "";
    case "reactionMessage":
      return typeof payload.text === "string" ? payload.text : "";
    default:
      return "";
  }
}

function normalizeMedia(variant?: { type: string; payload: Record<string, unknown> }): NormalizedMedia | undefined {
  if (!variant) {
    return undefined;
  }

  const mediaTypes = new Set(["audioMessage", "documentMessage", "imageMessage", "stickerMessage", "videoMessage"]);
  if (!mediaTypes.has(variant.type)) {
    return undefined;
  }

  const payload = variant.payload;

  return {
    caption: typeof payload.caption === "string" ? payload.caption : undefined,
    fileName: typeof payload.fileName === "string" ? payload.fileName : undefined,
    mimeType: typeof payload.mimetype === "string" ? payload.mimetype : undefined,
    size: (() => {
      const numericValue = toSerializableId(payload.fileLength);
      return numericValue ? Number(numericValue) : undefined;
    })(),
    type: variant.type
  };
}

function extractContextInfo(
  content: Record<string, unknown>,
  variant?: { type: string; payload: Record<string, unknown> }
): Record<string, unknown> | undefined {
  const payload = variant?.payload ?? content;
  if (payload.contextInfo && typeof payload.contextInfo === "object") {
    return payload.contextInfo as Record<string, unknown>;
  }

  return undefined;
}

function detectPeerFromMessage(message: Record<string, unknown>, includeRaw: boolean): NormalizedPeer | undefined {
  const key = typeof message.key === "object" && message.key !== null ? (message.key as Record<string, unknown>) : undefined;
  const remoteJid = normalizeJid(key?.remoteJid);

  if (!remoteJid) {
    return undefined;
  }

  return normalizePeer(
    {
      id: remoteJid,
      subject: typeof message.chatName === "string" ? message.chatName : undefined,
      title: typeof message.chatName === "string" ? message.chatName : undefined
    },
    includeRaw
  );
}

export function normalizeMessage(message: unknown, includeRaw = false): NormalizedMessage {
  const messageRecord = (message ?? {}) as Record<string, unknown>;
  const key = typeof messageRecord.key === "object" && messageRecord.key !== null ? (messageRecord.key as Record<string, unknown>) : {};
  const content = unwrapMessageContent(messageRecord.message);
  const variant = detectMessageVariant(content);
  const contextInfo = extractContextInfo(content, variant);
  const peer = detectPeerFromMessage(messageRecord, includeRaw);
  const messageId = toSerializableId(key.id) ?? toSerializableId(messageRecord.id);

  return {
    chatId: peer?.id,
    date: timestampToISOString(messageRecord.messageTimestamp),
    id: messageId,
    media: normalizeMedia(variant),
    messageId,
    outgoing: Boolean(key.fromMe),
    peer,
    raw: includeRaw ? safeRaw(message) : undefined,
    replyToMessageId: toSerializableId(contextInfo?.stanzaId),
    senderId: normalizeJid(key.participant ?? key.remoteJid),
    text: extractText(content, variant)
  };
}

export function normalizeEntity(value: unknown, includeRaw = false): NormalizedPeer {
  return normalizePeer(value, includeRaw) ?? { raw: includeRaw ? safeRaw(value) : undefined };
}
