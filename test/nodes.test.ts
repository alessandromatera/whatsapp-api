import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wantsChat } from "../src/nodes/chat-filter";
import { register } from "../src/nodes/register";
import { ANNA, ANNA_PHONE, arrive, FakeSocket, GROUP, readByMe, text } from "./helpers";

const { sockets } = vi.hoisted(() => ({ sockets: [] as any[] }));
vi.mock("@whiskeysockets/baileys", async (original) => ({
  ...await original<object>(),
  makeWASocket: (config: unknown) => { sockets.push(new FakeSocket(config)); return sockets[sockets.length - 1]; }
}));

const now = (): number => Math.floor(Date.now() / 1000);
const last = (): FakeSocket => sockets[sockets.length - 1];

/** The few parts of Node-RED that the nodes use. */
class FakeRed {
  nodesById = new Map<string, any>();
  routes = new Map<string, any>();
  types = new Map<string, any>();
  permissions = new Set<string>();
  auth = { needsPermission: (name: string) => { this.permissions.add(name); return "guard"; } };
  httpAdmin = {
    get: (path: string, guard: string, handler: any) => this.routes.set(`GET ${path}`, { guard, handler }),
    post: (path: string, guard: string, handler: any) => this.routes.set(`POST ${path}`, { guard, handler })
  };
  nodes = {
    createNode: (node: any, config: any) => { node.id = config.id; this.nodesById.set(config.id, node); },
    getNode: (id: string) => this.nodesById.get(id) ?? null,
    registerType: (name: string, constructor: any) => this.types.set(name, constructor)
  };
  settings: { userDir: string };
  constructor(userDir: string) { this.settings = { userDir }; }

  add(type: string, config: Record<string, unknown>): any {
    const node: any = Object.assign(new EventEmitter(), { error: vi.fn(), log: vi.fn(), send: vi.fn(), status: vi.fn(), warn: vi.fn() });
    this.types.get(type).call(node, config);
    return node;
  }
  async call(route: string, id: string): Promise<{ body: any; status: number }> {
    const answer = { body: undefined as any, status: 200 };
    const res: any = { json: (body: any) => { answer.body = body; return res; }, set: () => res, status: (code: number) => { answer.status = code; return res; } };
    await this.routes.get(route).handler({ params: { id } }, res);
    return answer;
  }
}

const close = (node: any): Promise<void> => new Promise((resolve, reject) => {
  node.emit("close", (error?: Error) => error ? reject(error) : resolve());
});
const input = (node: any, msg: any = {}): Promise<any> => new Promise((resolve, reject) => {
  let sent: any;
  node.emit("input", msg, (out: any) => { sent = out; }, (error?: Error) => error ? reject(error) : resolve(sent));
});

describe("nodes", () => {
  let account: any;
  let dir: string;
  let red: FakeRed;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-nodes-"));
    sockets.length = 0;
    red = new FakeRed(dir);
    register(red as never);
    account = red.add("whatsapp-api-config", { id: "acc" });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
  });
  afterEach(async () => {
    await close(account);
    rmSync(dir, { force: true, recursive: true });
  });

  it("keeps the session in the user folder", () => {
    expect(existsSync(join(dir, "whatsapp-sessions", "acc.db"))).toBe(true);
  });

  it("gives the unread messages by chat", async () => {
    await last().open();
    await last().emit(arrive(text(ANNA, "A1", now()), text(GROUP, "G1", now() - 5, {}, { participant: ANNA }), text(GROUP, "G2", now(), {}, { participant: ANNA })));
    const node = red.add("whatsapp-api-unread", { account: "acc", id: "u" });
    const out = await input(node, { topic: "kept" });
    expect(out.topic).toBe("kept");
    expect(out.whatsapp).toEqual({ chatCount: 2, connected: true, unreadCount: 3 });
    expect(Object.fromEntries(out.payload.map((chat: any) => [chat.id, chat.unreadCount]))).toEqual({ [ANNA]: 1, [GROUP]: 2 });
    expect(node.status).toHaveBeenLastCalledWith({ fill: "green", shape: "dot", text: "3 unread in 2 chats" });
    await last().emit(readByMe(GROUP, "G2"));
    expect((await input(node)).whatsapp.unreadCount).toBe(1);
  });

  it("still answers while the connection is down, and says so", async () => {
    await last().open();
    await last().emit(arrive(text(ANNA, "A1", now())));
    await last().close(408);
    const out = await input(red.add("whatsapp-api-unread", { account: "acc", id: "u" }));
    expect(out.whatsapp).toEqual({ chatCount: 1, connected: false, unreadCount: 1 });
  });

  it("downloads the photo or voice of one message", async () => {
    const node = red.add("whatsapp-api-media", { account: "acc", id: "i" });
    account.session.media = vi.fn(async () => Buffer.from("jpeg"));
    const out = await input(node, { payload: { chatId: ANNA, id: "P" }, topic: "kept" });
    expect(account.session.media).toHaveBeenCalledWith(ANNA, "P");
    expect(out).toEqual({ payload: Buffer.from("jpeg"), topic: "kept" });
    await expect(input(node, { payload: "x" })).rejects.toThrow("needs the chatId");
    account.session.media = vi.fn(async () => { throw new Error("gone"); });
    await expect(input(node, { payload: { chatId: ANNA, id: "P" } })).rejects.toThrow("gone");
  });

  it("gives an error when the phone is not linked", async () => {
    const node = red.add("whatsapp-api-unread", { account: "acc", id: "u" });
    await last().emit({ "connection.update": { qr: "code" } });
    await expect(input(node)).rejects.toThrow("scan the QR code");
    await last().open();
    await last().close(401);
    await expect(input(node)).rejects.toThrow("unlinked from the phone");
    await expect(input(red.add("whatsapp-api-unread", { account: "gone", id: "u2" }))).rejects.toThrow("Choose a WhatsApp account");
  });

  it("sends new messages of the wanted chats, until closed", async () => {
    await last().open();
    const node = red.add("whatsapp-api-in", { account: "acc", chatKind: "private", id: "in" });
    await last().emit(arrive(text(ANNA, "A1", now()), text(GROUP, "G1", now(), {}, { participant: ANNA })));
    expect(node.send).toHaveBeenCalledTimes(1);
    expect(node.send.mock.calls[0][0]).toMatchObject({ payload: "text A1", whatsapp: { chat: { id: ANNA }, id: "A1" } });
    node.emit("close");
    await last().emit(arrive(text(ANNA, "A2", now())));
    expect(node.send).toHaveBeenCalledTimes(1);
    expect(account.session.listenerCount("status")).toBe(0);
  });

  it("shows the QR code only to who can change the account", async () => {
    await last().emit({ "connection.update": { qr: "code" } });
    const { body } = await red.call("GET /whatsapp-api/:id/session", "acc");
    expect(body.state).toBe("qr");
    expect(Buffer.from(body.qr.split(",")[1], "base64").toString()).toMatch(/^<svg/);
    expect([...red.routes.values()].every(({ guard }) => guard === "guard")).toBe(true);
    expect([...red.permissions]).toEqual(["whatsapp-api.write"]);
    expect((await red.call("GET /whatsapp-api/:id/session", "other")).status).toBe(404);
  });

  it("links again only when the current link does not work", async () => {
    await last().open();
    expect(await red.call("POST /whatsapp-api/:id/link", "acc")).toMatchObject({ status: 409 });
    expect(sockets).toHaveLength(1);
    expect(await red.call("POST /whatsapp-api/:id/unlink", "acc")).toMatchObject({ status: 200 });
    expect(account.session.status.state).toBe("logged-out");
    await red.call("POST /whatsapp-api/:id/link", "acc");
    expect(sockets).toHaveLength(2);
    // A second click must not throw away the code just shown
    await last().emit({ "connection.update": { qr: "code" } });
    await red.call("POST /whatsapp-api/:id/link", "acc");
    expect(sockets).toHaveLength(2);
  });

  it("closes cleanly when it had not finished starting", async () => {
    const other = red.add("whatsapp-api-config", { id: "other" });
    await close(other);
    expect(other.session.status.state).toBe("stopped");
    expect(other.error).not.toHaveBeenCalled();
  });
});

describe("wantsChat", () => {
  const chat = { archived: false, id: ANNA, locked: false, muted: false, name: "Anna", type: "private" as const };
  const wants = (config: object, extra: object = {}): boolean =>
    wantsChat(config, { ...chat, ...extra }, (id) => id === ANNA_PHONE ? ANNA : id);

  it("leaves out archived and locked chats unless asked", () => {
    expect(wants({})).toBe(true);
    expect(wants({}, { archived: true })).toBe(false);
    expect(wants({ includeArchived: true }, { archived: true })).toBe(true);
    expect(wants({}, { locked: true })).toBe(false);
    expect(wants({ includeLocked: true }, { locked: true })).toBe(true);
  });
  it("leaves out muted chats only when asked", () => {
    expect(wants({}, { muted: true })).toBe(true);
    expect(wants({ includeMuted: false }, { muted: true })).toBe(false);
  });
  it("uses the list as the only chats or as the exceptions", () => {
    const chats = [{ id: ANNA, name: "Anna" }];
    expect(wants({ chatMode: "only", chats })).toBe(true);
    expect(wants({ chatMode: "except", chats })).toBe(false);
    expect(wants({ chatMode: "all", chats }, { id: GROUP })).toBe(true);
    expect(wants({ chatMode: "only", chats }, { id: GROUP })).toBe(false);
    expect(wants({ chatMode: "only", chats: [] })).toBe(false);
  });
  it("recognises a chat saved with its old phone id", () => {
    expect(wants({ chatMode: "only", chats: [{ id: ANNA_PHONE, name: "Anna" }] })).toBe(true);
  });
  it("can use only groups", () => {
    expect(wants({ chatKind: "group" })).toBe(false);
    expect(wants({ chatKind: "group" }, { type: "group" })).toBe(true);
  });
});
