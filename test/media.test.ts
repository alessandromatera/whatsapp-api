import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getMediaKeys } from "@whiskeysockets/baileys";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhatsAppSession } from "../src/whatsapp/session";
import { MessageStore } from "../src/whatsapp/store";
import { ANNA, arrive, FakeSocket, GROUP, ME, newStore, T, text } from "./helpers";

const mediaKey = randomBytes(32);
const photo = (id: string, extra: object = {}) =>
  text(ANNA, id, T, { message: { imageMessage: { caption: "look", directPath: "/v/photo.enc", mediaKey, ...extra } } });

describe("photos and voice messages", () => {
  let dir: string;
  let session: WhatsAppSession;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-image-"));
    session = new WhatsAppSession({ file: join(dir, "a.db"), makeSocket: (config) => (socket = new FakeSocket(config)) as any });
    await session.start();
    await socket.open();
  });
  let socket: FakeSocket;
  afterEach(async () => {
    vi.unstubAllGlobals();
    await session.stop();
    rmSync(dir, { force: true, recursive: true });
  });

  const serve = async (data: Buffer, damage = false, kind: "audio" | "image" = "image") => {
    const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, kind);
    const cipher = createCipheriv("aes-256-cbc", cipherKey, iv);
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    const mac = createHmac("sha256", macKey!).update(iv).update(body).digest().subarray(0, 10);
    if (damage) body[0] ^= 1;
    const fetched = vi.fn(async () => new Response(Buffer.concat([body, mac])));
    vi.stubGlobal("fetch", fetched);
    return fetched;
  };

  it("downloads and decrypts the photo of a message", async () => {
    const fetched = await serve(Buffer.from("jpeg data"));
    await socket.emit(arrive(photo("P")));
    expect((await session.media(ANNA, "P")).toString()).toBe("jpeg data");
    expect(String((fetched.mock.calls as any)[0][0])).toMatch(/^https:\/\/[a-z0-9.-]*whatsapp\.net\/v\/photo\.enc/);
    expect(JSON.stringify(session.unread())).not.toContain("mediaKey");
  });

  it("downloads a voice message", async () => {
    await serve(Buffer.from("ogg data"), false, "audio");
    await socket.emit(arrive(text(ANNA, "V", T, { message: { audioMessage: { directPath: "/v/voice.enc", mediaKey, ptt: true } } })));
    expect(session.unread()[0].messages[0].type).toBe("voice");
    expect((await session.media(ANNA, "V")).toString()).toBe("ogg data");
  });

  it("refuses a damaged or a huge photo", async () => {
    await socket.emit(arrive(photo("P")));
    await serve(Buffer.from("jpeg data"), true);
    await expect(session.media(ANNA, "P")).rejects.toThrow();
    await serve(Buffer.alloc(21 * 1024 * 1024));
    await expect(session.media(ANNA, "P")).rejects.toThrow("too big");
  });

  it("gives an error for messages without a photo", async () => {
    await socket.emit(arrive(text(ANNA, "A", T), photo("NOKEY", { mediaKey: undefined })));
    for (const id of ["A", "NOKEY", "unknown"]) await expect(session.media(ANNA, id)).rejects.toThrow("no photo or voice");
  });

  it("keeps the photo when the caption is edited", () => {
    const store = newStore();
    store.ingest(arrive(photo("P")));
    store.ingest(arrive(text(ANNA, "E", T + 1, { message: { protocolMessage: {
      editedMessage: { imageMessage: { caption: "new" } }, key: { id: "P", remoteJid: ANNA }, type: 14 } } })));
    expect(store.unread()[0].messages[0].text).toBe("new");
    expect(store.media(ANNA, "P")?.source.directPath).toBe("/v/photo.enc");
  });

  it("opens a file made by version 0.1.0", () => {
    const db = new DatabaseSync(":memory:");
    new MessageStore(db).setMe(ME);
    db.exec("ALTER TABLE messages DROP COLUMN media; INSERT INTO chats (id) VALUES ('" + GROUP + "')");
    db.prepare("INSERT INTO messages (chat, id, ts, sender, type, text, read) VALUES (?, 'OLD', ?, ?, 'image', '', 0)").run(GROUP, T, ANNA);
    const store = new MessageStore(db);
    expect(store.unread()[0].messages[0].id).toBe("OLD");
    expect(store.media(GROUP, "OLD")).toBeUndefined();
    store.ingest(arrive(photo("P")));
    expect(store.media(ANNA, "P")).toBeDefined();
  });

  it("opens a file made by version 0.2.0", () => {
    const db = new DatabaseSync(":memory:");
    const old = new MessageStore(db);
    old.setMe(ME);
    old.ingest(arrive(photo("P")));
    db.exec("ALTER TABLE messages RENAME COLUMN media TO image");
    expect(new MessageStore(db).media(ANNA, "P")).toMatchObject({ kind: "image", source: { directPath: "/v/photo.enc" } });
  });
});
