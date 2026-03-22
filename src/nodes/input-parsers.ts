import type { HistoryRequest, SendRequest } from "../whatsapp/types";

function normalizePeerValue(value: unknown): string | number | Record<string, unknown> | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (value && typeof value === "object") {
    return value as Record<string, unknown>;
  }

  return undefined;
}

function normalizeInteger(value: unknown, fallback: number, min = 1, max = 100): number {
  const numericValue = Number(value);

  if (!Number.isFinite(numericValue)) {
    return fallback;
  }

  return Math.min(Math.max(Math.trunc(numericValue), min), max);
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    const normalizedValue = value.trim().toLowerCase();
    if (normalizedValue === "true") {
      return true;
    }

    if (normalizedValue === "false") {
      return false;
    }
  }

  return fallback;
}

function normalizeBeforeValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  return undefined;
}

export function parseSendRequest(msg: Record<string, unknown>, defaultPeer?: unknown): SendRequest {
  const whatsapp = (msg.whatsapp as Record<string, unknown> | undefined) ?? {};
  const payload = msg.payload;
  const peer = normalizePeerValue(whatsapp.peer ?? msg.peer ?? defaultPeer);

  if (!peer) {
    throw new Error("No WhatsApp chat id provided. Configure a default peer or set msg.whatsapp.peer.");
  }

  let text: string | undefined;
  let caption: string | undefined;
  let media: SendRequest["media"];

  if (Buffer.isBuffer(payload)) {
    media = {
      file: payload,
      fileName: typeof whatsapp.fileName === "string" ? whatsapp.fileName : "whatsapp-upload.bin",
      mimeType: typeof whatsapp.mimeType === "string" ? whatsapp.mimeType : undefined
    };
    caption = typeof whatsapp.caption === "string" ? whatsapp.caption : undefined;
  } else if (typeof payload === "string") {
    const payloadText = payload.trim();
    if (typeof whatsapp.mediaPath === "string" && whatsapp.mediaPath.trim()) {
      media = {
        file: whatsapp.mediaPath.trim(),
        fileName: typeof whatsapp.fileName === "string" ? whatsapp.fileName : undefined,
        mimeType: typeof whatsapp.mimeType === "string" ? whatsapp.mimeType : undefined
      };
      caption = payloadText || (typeof whatsapp.caption === "string" ? whatsapp.caption : undefined);
    } else {
      text = payloadText;
    }
  } else if (payload && typeof payload === "object") {
    const payloadRecord = payload as Record<string, unknown>;
    const mediaCandidate = payloadRecord.mediaPath ?? payloadRecord.filePath ?? whatsapp.mediaPath;
    const bufferCandidate = payloadRecord.mediaBuffer ?? whatsapp.mediaBuffer;
    const textCandidate = payloadRecord.text ?? payloadRecord.message ?? payloadRecord.caption;
    const fileName =
      (typeof payloadRecord.fileName === "string" && payloadRecord.fileName) ||
      (typeof whatsapp.fileName === "string" && whatsapp.fileName) ||
      undefined;
    const mimeType =
      (typeof payloadRecord.mimeType === "string" && payloadRecord.mimeType) ||
      (typeof whatsapp.mimeType === "string" && whatsapp.mimeType) ||
      undefined;

    if (typeof mediaCandidate === "string" && mediaCandidate.trim()) {
      media = {
        file: mediaCandidate.trim(),
        fileName,
        mimeType
      };
    } else if (Buffer.isBuffer(bufferCandidate)) {
      media = {
        file: bufferCandidate,
        fileName: fileName ?? "whatsapp-upload.bin",
        mimeType
      };
    }

    if (typeof textCandidate === "string" && textCandidate.trim()) {
      if (media) {
        caption = textCandidate.trim();
      } else {
        text = textCandidate.trim();
      }
    }
  }

  if (!caption && typeof whatsapp.caption === "string" && whatsapp.caption.trim()) {
    caption = whatsapp.caption.trim();
  }

  if (!media && !text) {
    throw new Error("Nothing to send. Provide text in msg.payload or media in msg.payload/msg.whatsapp.");
  }

  return {
    caption,
    media,
    peer,
    text
  };
}

export function parseHistoryRequest(
  msg: Record<string, unknown>,
  defaults: { includeRaw: boolean; limit: number; peer?: unknown; unreadOnly: boolean }
): HistoryRequest {
  const whatsapp = (msg.whatsapp as Record<string, unknown> | undefined) ?? {};
  const peer = normalizePeerValue(whatsapp.peer ?? msg.peer ?? defaults.peer);

  if (!peer) {
    throw new Error("No WhatsApp chat id provided. Configure a default peer or set msg.whatsapp.peer.");
  }

  return {
    before: normalizeBeforeValue(whatsapp.before ?? whatsapp.beforeMessageId ?? msg.before ?? msg.offsetId),
    includeRaw: Boolean(whatsapp.includeRaw ?? defaults.includeRaw),
    limit: normalizeInteger(whatsapp.limit ?? msg.limit, defaults.limit),
    peer,
    unreadOnly: normalizeBoolean(whatsapp.unreadOnly ?? msg.unreadOnly, defaults.unreadOnly)
  };
}
