import type { AuthStatus, NormalizedMessage, NormalizedPeer } from "./types";

const MIME_TYPES: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webp": "image/webp",
  ".zip": "application/zip"
};

export function formatError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === "string" && error.trim()) {
    return error;
  }

  const nestedMessage =
    typeof error === "object" &&
    error !== null &&
    "output" in error &&
    typeof (error as { output?: { payload?: { message?: unknown } } }).output?.payload?.message === "string"
      ? (error as { output: { payload: { message: string } } }).output.payload.message
      : undefined;

  if (nestedMessage) {
    return nestedMessage;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return "Unknown WhatsApp error";
  }
}

export function toSerializableId(value: unknown): string | undefined {
  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  if (!value || typeof value !== "object") {
    return undefined;
  }

  const candidateKeys = ["id", "jid", "remoteJid", "participant", "user"];
  for (const key of candidateKeys) {
    if (!(key in value)) {
      continue;
    }

    const candidate = toSerializableId((value as Record<string, unknown>)[key]);
    if (candidate) {
      return candidate;
    }
  }

  if ("toString" in value && typeof (value as { toString: () => string }).toString === "function") {
    const stringValue = (value as { toString: () => string }).toString();
    if (stringValue && stringValue !== "[object Object]") {
      return stringValue;
    }
  }

  return undefined;
}

export function safeRaw(value: unknown): unknown {
  if (!value) {
    return undefined;
  }

  try {
    return JSON.parse(
      JSON.stringify(value, (_key, item) => {
        if (typeof item === "bigint") {
          return item.toString();
        }

        if (item && typeof item === "object" && "toJSON" in item && typeof (item as { toJSON: () => unknown }).toJSON === "function") {
          try {
            return (item as { toJSON: () => unknown }).toJSON();
          } catch {
            return undefined;
          }
        }

        return item;
      })
    );
  } catch {
    return undefined;
  }
}

export function normalizeJid(value: unknown): string | undefined {
  const jid = toSerializableId(value);
  if (!jid) {
    return undefined;
  }

  const [local, domain] = jid.split("@");
  if (!domain) {
    return jid;
  }

  const normalizedLocal = local.includes(":") ? local.split(":")[0] : local;
  return `${normalizedLocal}@${domain}`;
}

export function detectPeerType(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  if (value === "status@broadcast") {
    return "status";
  }

  if (value.endsWith("@g.us")) {
    return "group";
  }

  if (value.endsWith("@broadcast")) {
    return "broadcast";
  }

  if (value.endsWith("@s.whatsapp.net") || value.endsWith("@lid")) {
    return "user";
  }

  return undefined;
}

export function normalizePeer(value: unknown, includeRaw = false): NormalizedPeer | undefined {
  if (typeof value === "string") {
    const jid = normalizeJid(value);
    if (!jid) {
      return undefined;
    }

    return {
      id: jid,
      raw: includeRaw ? safeRaw(value) : undefined,
      ref: jid,
      type: detectPeerType(jid)
    };
  }

  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const id = normalizeJid(record.id ?? record.jid ?? record.remoteJid ?? record.user);
  const titleCandidates = [record.subject, record.name, record.title, record.notify, record.pushName].filter(
    (item): item is string => typeof item === "string" && Boolean(item.trim())
  );
  const title = titleCandidates[0];
  const ref = id;

  return {
    id,
    raw: includeRaw ? safeRaw(value) : undefined,
    ref,
    title,
    type: detectPeerType(id)
  };
}

export function peerInputFromValue(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      throw new Error("WhatsApp chat id cannot be empty.");
    }

    if (trimmed.includes("@")) {
      return normalizeJid(trimmed) ?? trimmed;
    }

    if (/^\+?\d+$/.test(trimmed)) {
      return `${trimmed.replace(/^\+/, "")}@s.whatsapp.net`;
    }

    if (trimmed.includes("-")) {
      return `${trimmed}@g.us`;
    }

    return trimmed;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return `${Math.trunc(value)}@s.whatsapp.net`;
  }

  if (typeof value === "bigint") {
    return `${value.toString()}@s.whatsapp.net`;
  }

  if (value && typeof value === "object") {
    const normalized = normalizePeer(value);
    if (normalized?.id) {
      return normalized.id;
    }
  }

  throw new Error("WhatsApp peer must be a JID, phone number, or peer object.");
}

export function statusLabel(state: AuthStatus["state"], error?: string): string {
  switch (state) {
    case "connecting":
      return "Connecting";
    case "awaiting_qr":
      return "Awaiting QR scan";
    case "connected":
      return "Connected";
    case "error":
      return error ? `Error: ${error}` : "Error";
    default:
      return "Disconnected";
  }
}

export function coerceTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "bigint") {
    return Number(value);
  }

  if (typeof value === "string" && value.trim()) {
    const numericValue = Number(value);
    if (Number.isFinite(numericValue)) {
      return numericValue;
    }
  }

  const low =
    typeof value === "object" && value !== null && "low" in value ? Number((value as { low?: unknown }).low) : undefined;
  const high =
    typeof value === "object" && value !== null && "high" in value ? Number((value as { high?: unknown }).high) : undefined;
  if (low !== undefined && high !== undefined && Number.isFinite(low) && Number.isFinite(high)) {
    return (high * 0x100000000) + low;
  }

  const serialized = toSerializableId(value);
  if (!serialized) {
    return undefined;
  }

  const numericValue = Number(serialized);
  return Number.isFinite(numericValue) ? numericValue : undefined;
}

export function timestampToISOString(value: unknown): string | undefined {
  const numericValue = coerceTimestamp(value);
  if (numericValue === undefined || !Number.isFinite(numericValue)) {
    return undefined;
  }

  const milliseconds = numericValue > 10_000_000_000 ? numericValue : numericValue * 1000;
  return new Date(milliseconds).toISOString();
}

export function guessMimeType(fileName?: string): string | undefined {
  if (!fileName) {
    return undefined;
  }

  const lower = fileName.toLowerCase();
  const extension = Object.keys(MIME_TYPES).find((item) => lower.endsWith(item));
  return extension ? MIME_TYPES[extension] : undefined;
}

export function stripRawFromMessage(message: NormalizedMessage): NormalizedMessage {
  return {
    ...message,
    peer: message.peer ? { ...message.peer, raw: undefined } : undefined,
    raw: undefined
  };
}
