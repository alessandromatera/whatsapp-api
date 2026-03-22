import { describe, expect, it } from "vitest";

import { SessionController } from "../src/whatsapp/session-controller";
import type { AuthStateBinding, MessagingSocketLike, SocketEventEmitterLike } from "../src/whatsapp/types";

class FakeSocketEvents implements SocketEventEmitterLike {
  private readonly listeners = new Map<string, Set<(payload: any) => void>>();

  emit(eventName: string, payload: any): void {
    for (const listener of this.listeners.get(eventName) ?? []) {
      listener(payload);
    }
  }

  off(eventName: string, listener: (payload: any) => void): void {
    this.listeners.get(eventName)?.delete(listener);
  }

  on(eventName: string, listener: (payload: any) => void): void {
    const listeners = this.listeners.get(eventName) ?? new Set();
    listeners.add(listener);
    this.listeners.set(eventName, listeners);
  }
}

class FakeSocket implements MessagingSocketLike {
  public readonly ev = new FakeSocketEvents();
  public logoutCalled = false;

  async logout(): Promise<void> {
    this.logoutCalled = true;
  }

  async sendMessage(): Promise<unknown> {
    return {};
  }
}

function authState(): AuthStateBinding {
  return {
    saveCreds: async () => undefined,
    state: {}
  };
}

describe("SessionController", () => {
  it("waits for a QR code and then transitions to connected", async () => {
    const socket = new FakeSocket();
    const controller = new SessionController({
      authStateFactory: async () => authState(),
      hasSessionFactory: async () => true,
      qrCodeFactory: async (qrText) => `data:${qrText}`,
      socketFactory: () => socket
    });

    await controller.connect({ dataDir: "/tmp/whatsapp-session-1" });
    socket.ev.emit("connection.update", { qr: "SCAN-ME" });

    const awaitingQr = await controller.waitForState(["awaiting_qr"], 100);
    expect(awaitingQr).toEqual({
      error: undefined,
      label: "Awaiting QR scan",
      qrDataUrl: "data:SCAN-ME",
      qrText: "SCAN-ME",
      state: "awaiting_qr"
    });

    socket.ev.emit("connection.update", { connection: "open" });
    const connected = await controller.waitForState(["connected"], 100);
    expect(connected).toEqual({
      error: undefined,
      label: "Connected",
      qrDataUrl: undefined,
      qrText: undefined,
      state: "connected"
    });
  });

  it("clears the stored session when disconnect is requested", async () => {
    const socket = new FakeSocket();
    let cleared = false;

    const controller = new SessionController({
      authStateFactory: async () => authState(),
      clearSessionFactory: async () => {
        cleared = true;
      },
      hasSessionFactory: async () => false,
      socketFactory: () => socket
    });

    await controller.connect({ dataDir: "/tmp/whatsapp-session-2" });
    await controller.disconnect({ clearSession: true });

    expect(socket.logoutCalled).toBe(true);
    expect(cleared).toBe(true);
    expect(controller.getStatus()).toEqual({
      error: undefined,
      label: "Disconnected",
      qrDataUrl: undefined,
      qrText: undefined,
      state: "disconnected"
    });
  });

  it("emits unread chat updates from Baileys chat events", async () => {
    const socket = new FakeSocket();
    const controller = new SessionController({
      authStateFactory: async () => authState(),
      hasSessionFactory: async () => true,
      socketFactory: () => socket
    });
    const unreadUpdates: Array<{ chatId: string; unreadCount: number }> = [];
    controller.onChatUnread((update) => {
      unreadUpdates.push(update);
    });

    await controller.connect({ dataDir: "/tmp/whatsapp-session-3" });
    socket.ev.emit("messaging-history.set", {
      chats: [
        { id: "393331234567@s.whatsapp.net", unreadCount: 3 },
        { id: "ignored@s.whatsapp.net" }
      ]
    });
    socket.ev.emit("chats.update", [
      { id: "393331234567@s.whatsapp.net", unreadCount: 0 },
      { id: "393331234567@s.whatsapp.net", unreadCount: -1 },
      { id: "393331234567@s.whatsapp.net", unreadCount: null }
    ]);

    expect(unreadUpdates).toEqual([
      { chatId: "393331234567@s.whatsapp.net", unreadCount: 3 },
      { chatId: "393331234567@s.whatsapp.net", unreadCount: 0 },
      { chatId: "393331234567@s.whatsapp.net", unreadCount: 0 },
      { chatId: "393331234567@s.whatsapp.net", unreadCount: 0 }
    ]);
  });
});
