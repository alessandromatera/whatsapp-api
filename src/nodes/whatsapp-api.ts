import { join } from "node:path";

import { parseHistoryRequest, parseSendRequest } from "./input-parsers";
import { WhatsAppRuntimeClient } from "../whatsapp/runtime-client";
import type { AuthStatus } from "../whatsapp/types";
import { formatError } from "../whatsapp/utils";

type NodeRedRuntime = any;
type NodeInstance = any;
type HttpRequest = any;
type HttpResponse = any;

function sanitizeAdminError(error: unknown): { error: string } {
  return { error: formatError(error) };
}

function statusToIndicator(status: AuthStatus): { fill: string; shape: string; text: string } {
  switch (status.state) {
    case "connected":
      return { fill: "green", shape: "dot", text: "connected" };
    case "connecting":
      return { fill: "blue", shape: "ring", text: "connecting" };
    case "awaiting_qr":
      return { fill: "yellow", shape: "ring", text: "scan qr" };
    case "error":
      return { fill: "red", shape: "ring", text: status.error ?? "error" };
    default:
      return { fill: "grey", shape: "ring", text: "disconnected" };
  }
}

function mergeWhatsappMetadata(msg: Record<string, unknown>, payload: unknown, whatsappData: Record<string, unknown>): Record<string, unknown> {
  const nextWhatsapp = {
    ...((msg.whatsapp as Record<string, unknown> | undefined) ?? {}),
    ...whatsappData
  };

  msg.payload = payload;
  msg.whatsapp = nextWhatsapp;
  return msg;
}

function asyncHandler(handler: (req: HttpRequest, res: HttpResponse) => Promise<void>) {
  return (req: HttpRequest, res: HttpResponse) => {
    void handler(req, res).catch((error) => {
      const { error: message } = sanitizeAdminError(error);
      const statusCode = error instanceof Error && error.message.includes("not found") ? 404 : 400;
      res.status(statusCode).json({ error: message });
    });
  };
}

function getPermissionMiddleware(RED: NodeRedRuntime, permission: string) {
  return RED.auth?.needsPermission ? RED.auth.needsPermission(permission) : (_req: HttpRequest, _res: HttpResponse, next: () => void) => next();
}

function getConfigNode(RED: NodeRedRuntime, id: string): NodeInstance {
  const node = RED.nodes.getNode(id);
  if (!node || !node.client) {
    throw new Error("WhatsApp config node not found. Deploy the flow and try again.");
  }

  return node;
}

function buildDefaultDataDir(RED: NodeRedRuntime, nodeId: string): string {
  const userDir = typeof RED.settings?.userDir === "string" && RED.settings.userDir.trim() ? RED.settings.userDir : process.cwd();
  return join(userDir, "whatsapp-api", nodeId);
}

function extractChatIdFromMessage(message: Record<string, unknown>): string | undefined {
  if (typeof message.chatId === "string" && message.chatId.trim()) {
    return message.chatId.trim();
  }

  const peer = typeof message.peer === "object" && message.peer !== null ? (message.peer as Record<string, unknown>) : undefined;
  if (typeof peer?.id === "string" && peer.id.trim()) {
    return peer.id.trim();
  }

  return undefined;
}

function extractMessageId(message: Record<string, unknown>): string | undefined {
  const messageId = message.messageId ?? message.id;
  return messageId === undefined ? undefined : String(messageId);
}

module.exports = function registerWhatsAppApiNodes(RED: NodeRedRuntime) {
  const adminRead = getPermissionMiddleware(RED, "flows.read");
  const adminWrite = getPermissionMiddleware(RED, "flows.write");

  RED.httpAdmin.get(
    "/whatsapp-api/config/:id/status",
    adminRead,
    asyncHandler(async (req, res) => {
      const node = getConfigNode(RED, req.params.id);
      res.json({ status: node.client.getStatus() });
    })
  );

  RED.httpAdmin.post(
    "/whatsapp-api/config/:id/connect",
    adminWrite,
    asyncHandler(async (req, res) => {
      const node = getConfigNode(RED, req.params.id);
      const status = await node.client.start({ force: true });
      res.json({ status });
    })
  );

  RED.httpAdmin.post(
    "/whatsapp-api/config/:id/test",
    adminWrite,
    asyncHandler(async (req, res) => {
      const node = getConfigNode(RED, req.params.id);
      const status = await node.client.testConnection();
      res.json({ status });
    })
  );

  RED.httpAdmin.post(
    "/whatsapp-api/config/:id/disconnect",
    adminWrite,
    asyncHandler(async (req, res) => {
      const node = getConfigNode(RED, req.params.id);
      await node.client.disconnect({ clearSession: true });
      res.json({ status: node.client.getStatus() });
    })
  );

  function WhatsAppApiConfigNode(this: NodeInstance, config: Record<string, unknown>) {
    RED.nodes.createNode(this, config);

    const configuredDataDir = typeof config.dataDir === "string" && config.dataDir.trim() ? config.dataDir.trim() : undefined;

    this.client = new WhatsAppRuntimeClient({
      dataDir: configuredDataDir ?? buildDefaultDataDir(RED, this.id),
      reconnectMaxMs: Math.max(Number(config.reconnectMaxMs ?? 30000), 1000),
      reconnectMinMs: Math.max(Number(config.reconnectMinMs ?? 2000), 250)
    });

    this.getStatus = () => this.client.getStatus();

    void this.client.start();

    this.on("close", (_removed: boolean, done: (error?: Error) => void) => {
      this.client
        .close()
        .then(() => done())
        .catch((error: unknown) => done(new Error(formatError(error))));
    });
  }

  function WhatsAppApiInNode(this: NodeInstance, config: Record<string, unknown>) {
    RED.nodes.createNode(this, config);

    const account = RED.nodes.getNode(config.account);
    if (!account?.client) {
      this.status({ fill: "red", shape: "ring", text: "config missing" });
      return;
    }

    const includeRaw = Boolean(config.includeRaw);
    const unreadOnly = Boolean(config.unreadOnly);
    const removeStatusListener = account.client.onStatus((status: AuthStatus) => {
      this.status(statusToIndicator(status));
    });

    const emitMessage = (message: Record<string, unknown>) => {
      const whatsappData = includeRaw ? message : { ...message, raw: undefined };
      this.send({
        payload: message.text ?? "",
        whatsapp: whatsappData
      });
    };

    if (!unreadOnly) {
      const removeMessageListener = account.client.onMessage((message: Record<string, unknown>) => {
        emitMessage(message);
      });

      this.on("close", () => {
        removeMessageListener();
        removeStatusListener();
      });

      return;
    }

    const currentUnreadCounts = new Map<string, number>();
    const pendingUnreadCounts = new Map<string, number>();
    const refreshingChats = new Set<string>();
    const seenUnreadMessageIds = new Map<string, Set<string>>();

    const scheduleUnreadRefresh = (chatId: string, unreadCount: number) => {
      const normalizedChatId = chatId.trim();
      if (!normalizedChatId) {
        return;
      }

      pendingUnreadCounts.set(normalizedChatId, Math.max(Math.trunc(unreadCount), 0));
      void refreshUnreadChat(normalizedChatId);
    };

    const refreshUnreadChat = async (chatId: string) => {
      if (refreshingChats.has(chatId)) {
        return;
      }

      refreshingChats.add(chatId);

      try {
        while (pendingUnreadCounts.has(chatId)) {
          const unreadCount = pendingUnreadCounts.get(chatId) ?? 0;
          pendingUnreadCounts.delete(chatId);

          if (unreadCount <= 0) {
            seenUnreadMessageIds.delete(chatId);
            continue;
          }

          const unreadMessages = await account.client.getHistory({
            includeRaw,
            limit: unreadCount,
            peer: chatId,
            unreadOnly: true
          });
          const previousUnreadIds = seenUnreadMessageIds.get(chatId) ?? new Set<string>();
          const currentUnreadIds = new Set<string>();

          for (const unreadMessage of [...unreadMessages].reverse()) {
            const message = unreadMessage as Record<string, unknown>;
            const messageId = extractMessageId(message);
            if (!messageId || message.outgoing) {
              continue;
            }

            currentUnreadIds.add(messageId);
            if (previousUnreadIds.has(messageId)) {
              continue;
            }

            emitMessage(message);
          }

          if (currentUnreadIds.size > 0) {
            seenUnreadMessageIds.set(chatId, currentUnreadIds);
          } else {
            seenUnreadMessageIds.delete(chatId);
          }
        }
      } catch (error) {
        this.status({ fill: "red", shape: "ring", text: "unread failed" });
        this.error(new Error(formatError(error)));
      } finally {
        refreshingChats.delete(chatId);
        if (pendingUnreadCounts.has(chatId)) {
          void refreshUnreadChat(chatId);
        }
      }
    };

    const removeUnreadListener = account.client.onChatUnread((update: { chatId: string; unreadCount: number }) => {
      if (update.unreadCount > 0) {
        currentUnreadCounts.set(update.chatId, update.unreadCount);
      } else {
        currentUnreadCounts.delete(update.chatId);
      }

      scheduleUnreadRefresh(update.chatId, update.unreadCount);
    });

    const removeMessageListener = account.client.onMessage((message: Record<string, unknown>) => {
      if (message.outgoing) {
        return;
      }

      const chatId = extractChatIdFromMessage(message);
      if (!chatId) {
        return;
      }

      const unreadCount = currentUnreadCounts.get(chatId) ?? 0;
      if (unreadCount > 0) {
        scheduleUnreadRefresh(chatId, unreadCount);
      }
    });

    for (const update of account.client.getUnreadChats() as Array<{ chatId: string; unreadCount: number }>) {
      currentUnreadCounts.set(update.chatId, update.unreadCount);
      scheduleUnreadRefresh(update.chatId, update.unreadCount);
    }

    this.on("close", () => {
      removeMessageListener();
      removeUnreadListener();
      removeStatusListener();
    });
  }

  function WhatsAppApiSendNode(this: NodeInstance, config: Record<string, unknown>) {
    RED.nodes.createNode(this, config);

    const account = RED.nodes.getNode(config.account);
    if (!account?.client) {
      this.status({ fill: "red", shape: "ring", text: "config missing" });
      return;
    }

    const defaultPeer = typeof config.peer === "string" ? config.peer.trim() : undefined;
    const removeStatusListener = account.client.onStatus((status: AuthStatus) => {
      this.status(statusToIndicator(status));
    });

    this.on("input", async (msg: Record<string, unknown>, send: (message: unknown) => void, done: (error?: Error) => void) => {
      try {
        const request = parseSendRequest(msg, defaultPeer);
        const response = await account.client.send(request);
        send(mergeWhatsappMetadata(msg, response.text, response as unknown as Record<string, unknown>));
        done();
      } catch (error) {
        this.status({ fill: "red", shape: "ring", text: "send failed" });
        done(new Error(formatError(error)));
      }
    });

    this.on("close", () => {
      removeStatusListener();
    });
  }

  function WhatsAppApiHistoryNode(this: NodeInstance, config: Record<string, unknown>) {
    RED.nodes.createNode(this, config);

    const account = RED.nodes.getNode(config.account);
    if (!account?.client) {
      this.status({ fill: "red", shape: "ring", text: "config missing" });
      return;
    }

    const defaultPeer = typeof config.peer === "string" ? config.peer.trim() : undefined;
    const defaultLimit = Math.max(Number(config.limit ?? 10), 1);
    const includeRaw = Boolean(config.includeRaw);
    const unreadOnly = Boolean(config.unreadOnly);
    const removeStatusListener = account.client.onStatus((status: AuthStatus) => {
      this.status(statusToIndicator(status));
    });

    this.on("input", async (msg: Record<string, unknown>, send: (message: unknown) => void, done: (error?: Error) => void) => {
      try {
        const request = parseHistoryRequest(msg, {
          includeRaw,
          limit: defaultLimit,
          peer: defaultPeer,
          unreadOnly
        });
        const messages = await account.client.getHistory(request);
        send(
          mergeWhatsappMetadata(msg, messages, {
            history: messages,
            peer: messages[0]?.peer ?? { ref: String(request.peer) }
          })
        );
        done();
      } catch (error) {
        this.status({ fill: "red", shape: "ring", text: "history failed" });
        done(new Error(formatError(error)));
      }
    });

    this.on("close", () => {
      removeStatusListener();
    });
  }

  RED.nodes.registerType("whatsapp-api-config", WhatsAppApiConfigNode);
  RED.nodes.registerType("whatsapp-api-in", WhatsAppApiInNode);
  RED.nodes.registerType("whatsapp-api-send", WhatsAppApiSendNode);
  RED.nodes.registerType("whatsapp-api-history", WhatsAppApiHistoryNode);
};
