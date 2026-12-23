import { getContentType, isRealMessage, normalizeMessageContent, proto, WAMessageStubType } from "@whiskeysockets/baileys";
import type { WAMessage } from "@whiskeysockets/baileys";

export type MessageType =
  | "text" | "image" | "video" | "voice" | "audio" | "document" | "sticker" | "contact" | "location" | "poll" | "event"
  | "other"
  /** Arrived but not readable here: not decrypted yet, or shown only on the phone. */
  | "unavailable";

/** What is needed to download a photo or a voice message. Private: the key opens it. */
export interface MediaSource {
  directPath?: string;
  /** Base64 */
  mediaKey: string;
  url?: string;
}

export interface Content {
  media?: MediaSource;
  text: string;
  type: MessageType;
}

/** Baileys counts these as messages, but they say nothing. */
const SILENT = new Set([
  "albumMessage", // only announces the images that follow
  "messageHistoryNotice",
  "placeholderMessage",
  "keepInChatMessage",
  "pinInChatMessage",
  "encReactionMessage",
  "secretEncryptedMessage",
  "encEventResponseMessage",
  "eventCoverImage",
  "pollAddOptionMessage",
  "pollResultSnapshotMessage",
  "pollResultSnapshotMessageV3",
  "limitSharingMessage",
  "groupRootKeyShare",
  "rootSecretDistributeMessage"
]);

function download({ directPath, mediaKey, url }: any): { media?: MediaSource } {
  if (!mediaKey?.length || !(directPath || url)) return {};
  return { media: { directPath, mediaKey: Buffer.from(mediaKey).toString("base64"), url } };
}

/** What a message says, or null when it is not something a person wrote (reaction, vote, system notice...). */
export function readContent(message: Pick<WAMessage, "key" | "message" | "messageStubType">): Content | null {
  if (!message.message && message.messageStubType === WAMessageStubType.CIPHERTEXT) return { text: "", type: "unavailable" };
  if (!isRealMessage(message as WAMessage)) return null;
  const content = normalizeMessageContent(message.message)!;
  const key = getContentType(content)!;
  if (SILENT.has(key)) return null;

  // One view over every message kind: which fields exist depends on the kind
  const body = content[key] as any;
  const say = (type: MessageType, ...parts: unknown[]): Content => ({
    text: parts.filter((part) => typeof part === "string" && part.trim()).join("\n"),
    type
  });
  if (typeof body === "string") return say("text", body);
  // Wrappers that Baileys does not open (group mentions, animated stickers, spoilers...)
  if (typeof body.message === "object" && body.message) return readContent({ key: message.key, message: body.message });
  if (key.startsWith("pollCreationMessage")) {
    return say("poll", body.name, ...(body.options ?? []).map((option: any) => option.optionName && `- ${option.optionName}`));
  }

  switch (key) {
    case "extendedTextMessage": return say("text", body.text);
    case "imageMessage": return { ...say("image", body.caption), ...download(body) };
    case "videoMessage":
    case "ptvMessage": return say("video", body.caption);
    case "audioMessage": return { ...say(body.ptt ? "voice" : "audio"), ...download(body) };
    case "documentMessage": return say("document", body.fileName, body.caption);
    case "stickerMessage": return say("sticker");
    case "contactMessage":
    case "contactsArrayMessage": return say("contact", body.displayName);
    case "locationMessage":
    case "liveLocationMessage": return say("location", body.name, body.address, body.caption);
    case "eventMessage": return say("event", body.name, body.description);
    case "groupInviteMessage": return say("other", body.groupName, body.caption);
    // Messages from businesses and the answers to them
    case "templateMessage": {
      const template = body.hydratedTemplate ?? body.hydratedFourRowTemplate ?? {};
      return say("text", template.hydratedTitleText, template.hydratedContentText, body.interactiveMessageTemplate?.body?.text);
    }
    case "interactiveMessage": return say("text", body.header?.title, body.body?.text);
    case "buttonsMessage": return say("text", body.text, body.contentText);
    case "listMessage": return say("text", body.title, body.description);
    case "buttonsResponseMessage":
    case "templateButtonReplyMessage": return say("text", body.selectedDisplayText);
    case "listResponseMessage": return say("text", body.title);
    case "interactiveResponseMessage": return say("text", body.body?.text);
    default: return say("other");
  }
}

/** A message that changes an earlier one in the same chat: deleted for everyone, or edited. */
export function readCorrection(message: Pick<WAMessage, "message">): { id: string; edited?: proto.IMessage } | null {
  const protocol = normalizeMessageContent(message.message)?.protocolMessage;
  const id = protocol?.key?.id;
  if (!protocol || !id) return null;
  if (protocol.type === proto.Message.ProtocolMessage.Type.REVOKE) return { id };
  if (protocol.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && protocol.editedMessage) {
    return { edited: protocol.editedMessage, id };
  }
  return null;
}
