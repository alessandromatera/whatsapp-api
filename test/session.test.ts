import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhatsAppSession } from "../src/whatsapp/session";
import type { SessionStatus } from "../src/whatsapp/session";
import { ANNA, arrive, FakeSocket, GROUP, ME, T, text } from "./helpers";

describe("WhatsAppSession", () => {
  let dir: string;
  let file: string;
  let session: WhatsAppSession;
  let sockets: FakeSocket[];
  let states: string[];
  const last = () => sockets[sockets.length - 1];
  const create = () => {
    const created = new WhatsAppSession({ file, makeSocket: (config) => { sockets.push(new FakeSocket(config)); return last() as any; } });
    created.on("status", ({ state }: SessionStatus) => states.push(state));
    return created;
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: (T + 100) * 1000 });
    dir = mkdtempSync(join(tmpdir(), "wa-session-"));
    file = join(dir, "private", "account.db");
    sockets = [];
    states = [];
    session = create();
  });
  afterEach(async () => {
    await session.stop();
    vi.useRealTimers();
    rmSync(dir, { force: true, recursive: true });
  });

  it("links with a QR code and restarts at once when WhatsApp asks", async () => {
    await session.start();
    await last().emit({ "connection.update": { qr: "code" } });
    expect(session.status).toEqual({ qr: "code", state: "qr" });
    await last().close(515);
    expect(sockets).toHaveLength(2);
    await last().open();
    expect(states).toEqual(["connecting", "qr", "connecting", "connected"]);
  });

  it("never goes online and keeps its file private", async () => {
    await session.start();
    expect(last().config).toMatchObject({ markOnlineOnConnect: false, syncFullHistory: false });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("reconnects with growing waits, and starts over after a good connection", async () => {
    await session.start();
    await last().open();
    for (const wait of [2000, 4000, 8000]) {
      const before = sockets.length;
      await last().close(428);
      expect(session.status.state).toBe("reconnecting");
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(sockets).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(before + 1);
    }
    await last().open();
    await last().close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.status.state).toBe("connecting");
  });

  it("stops when unlinked on the phone, and links again on request", async () => {
    await session.start();
    await last().open();
    await last().emit(arrive(text(ANNA, "A", T)));
    await last().close(401);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(session.status.state).toBe("logged-out");
    expect(sockets).toHaveLength(1);

    await session.link();
    expect(last().config.auth.creds.me).toBeUndefined();
    await last().open();
    expect(session.unread()).toHaveLength(1); // same account
  });

  it.each([[440, "refused"], [403, "refused"], [408, "qr-expired"]])("does not insist after code %i without a link", async (code, state) => {
    await session.start();
    await last().close(code);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(session.status.state).toBe(state);
    expect(sockets).toHaveLength(1);
  });

  it("keeps the link and the messages over a restart", async () => {
    const received = vi.fn();
    session.on("message", received);
    await session.start();
    await last().open();
    await last().emit(arrive(text(ANNA, "A", T, { pushName: "Anna" })));
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ id: "A", senderName: "Anna" }));
    await session.stop();
    expect(last().end).toHaveBeenCalled();
    expect(last().logout).not.toHaveBeenCalled();
    expect(() => session.unread()).toThrow("not started");

    session = create();
    await session.start();
    expect(last().config.auth.creds.me).toEqual(ME);
    expect(session.unread()).toMatchObject([{ id: ANNA, unreadCount: 1 }]);
  });

  it("does not reconnect after stop", async () => {
    await session.start();
    await last().close(428);
    await session.stop();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(sockets).toHaveLength(1);
    expect(session.status.state).toBe("stopped");
  });

  it("trusts 'chat read' only once the catch-up is over", async () => {
    await session.start();
    await last().open();
    await last().emit(arrive(text(ANNA, "A", T)));
    await last().emit({ "chats.update": [{ id: ANNA, unreadCount: 0 }] });
    expect(session.unread()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(61_000);
    await last().emit({ "chats.update": [{ id: ANNA, unreadCount: 0 }] });
    expect(session.unread()).toEqual([]);
  });

  it("looks up group names that are missing", async () => {
    await session.start();
    await last().emit(arrive(text(GROUP, "G", T, {}, { participant: ANNA })));
    expect(session.unread()[0].name).toBe("Unknown group");
    await last().open();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.unread()[0].name).toBe("Family");
  });

  it("survives a listener that throws", async () => {
    session.on("message", () => { throw new Error("broken flow"); });
    await session.start();
    await last().open();
    await expect(last().emit(arrive(text(ANNA, "A", T)))).resolves.toBeUndefined();
    expect(session.unread()).toHaveLength(1);
  });

  it("unlinks only when connected", async () => {
    await session.start();
    await expect(session.logout()).rejects.toThrow("not connected");
    await last().open();
    await session.logout();
    expect(session.status.state).toBe("logged-out");
  });
});
