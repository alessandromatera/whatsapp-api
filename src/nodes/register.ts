import { join } from "node:path";
import type { Node, NodeAPI, NodeDef, NodeStatus } from "node-red";
import qrcode from "qrcode-generator";
import { WhatsAppSession } from "../whatsapp/session";
import type { SessionStatus } from "../whatsapp/session";
import type { IncomingMessage } from "../whatsapp/store";
import { wantsChat } from "./chat-filter";
import type { ChatFilterConfig } from "./chat-filter";

interface AccountConfig extends NodeDef { retentionDays?: number | string }
interface AccountNode extends Node {
  /** Runs one change of the session at a time. */
  change(work: () => Promise<void>): Promise<void>;
  session: WhatsAppSession;
}
interface ReaderConfig extends NodeDef, ChatFilterConfig { account: string }
interface UnreadConfig extends ReaderConfig { limitPerChat?: number | string }

const FOLDER = "whatsapp-sessions";
const PERMISSION = "whatsapp-api.write";

function indicator({ state }: SessionStatus): NodeStatus {
  switch (state) {
    case "connected": return { fill: "green", shape: "dot", text: "connected" };
    case "connecting": return { fill: "blue", shape: "ring", text: "connecting" };
    case "reconnecting": return { fill: "yellow", shape: "ring", text: "reconnecting" };
    case "qr": return { fill: "yellow", shape: "ring", text: "scan the QR code in the account" };
    case "qr-expired": return { fill: "red", shape: "ring", text: "not linked" };
    case "logged-out": return { fill: "red", shape: "ring", text: "unlinked from the phone" };
    case "refused": return { fill: "red", shape: "ring", text: "refused by WhatsApp" };
    case "stopped": return { fill: "grey", shape: "ring", text: "stopped" };
  }
}

/** Why the stored messages cannot be trusted to be current, or undefined while the phone is linked. */
function notLinked({ detail, state }: SessionStatus): string | undefined {
  if (state === "connected" || state === "connecting" || state === "reconnecting") return undefined;
  return `WhatsApp is not available: ${indicator({ state }).text}${detail ? ` (${detail})` : ""}`;
}

function qrImage(text: string): string {
  const code = qrcode(0, "L");
  code.addData(text);
  code.make();
  return `data:image/svg+xml;base64,${Buffer.from(code.createSvgTag({ margin: 16, scalable: true })).toString("base64")}`;
}

/** A positive whole number, or undefined to use the default. */
function count(value: unknown): number | undefined {
  const number = Math.floor(Number(value));
  return number > 0 ? number : undefined;
}

export function register(RED: NodeAPI): void {
  const accountOf = (id: string): AccountNode | undefined => {
    const node = RED.nodes.getNode(id) as AccountNode | null;
    return node?.session ? node : undefined;
  };

  RED.nodes.registerType("whatsapp-api-config", function (this: AccountNode, config: AccountConfig) {
    RED.nodes.createNode(this, config);
    const session = this.session = new WhatsAppSession({
      file: join(RED.settings.userDir ?? process.cwd(), FOLDER, `${this.id}.db`),
      log: { error: (text) => this.error(text), info: (text) => this.log(text), warn: (text) => this.warn(text) },
      retentionDays: count(config.retentionDays)
    });
    // One listener per node that uses the account
    session.setMaxListeners(0);

    let last: Promise<void> = Promise.resolve();
    this.change = (work) => {
      const result = last.then(work);
      last = result.catch(() => undefined);
      return result;
    };

    this.change(() => session.start())
      .catch((error: Error) => this.error(`Could not start the WhatsApp session: ${error.message}`));
    this.on("close", (done: (error?: Error) => void) => {
      this.change(() => session.stop()).then(() => done(), done);
    });
  });

  /** Shows the state of the account on a node. Returns its session. */
  function follow(node: Node, accountId: string): WhatsAppSession | undefined {
    const session = accountOf(accountId)?.session;
    if (!session) {
      node.status({ fill: "red", shape: "ring", text: "no account" });
      return undefined;
    }
    const show = (status: SessionStatus): void => { node.status(indicator(status)); };
    show(session.status);
    session.on("status", show);
    node.on("close", () => { session.off("status", show); });
    return session;
  }

  RED.nodes.registerType("whatsapp-api-in", function (this: Node, config: ReaderConfig) {
    RED.nodes.createNode(this, config);
    const session = follow(this, config.account);
    if (!session) return;
    const receive = (message: IncomingMessage): void => {
      if (!wantsChat(config, message.chat, (id) => session.chatId(id))) return;
      this.send({ payload: message.text, topic: message.chat.name, whatsapp: message } as never);
    };
    session.on("message", receive);
    this.on("close", () => { session.off("message", receive); });
  });

  RED.nodes.registerType("whatsapp-api-unread", function (this: Node, config: UnreadConfig) {
    RED.nodes.createNode(this, config);
    const session = follow(this, config.account);
    this.on("input", (msg, send, done) => {
      try {
        if (!session) throw new Error("Choose a WhatsApp account");
        const problem = notLinked(session.status);
        if (problem) throw new Error(problem);
        const chats = session.unread({
          includeArchived: config.includeArchived,
          includeLocked: config.includeLocked,
          limitPerChat: count(config.limitPerChat)
        }).filter((chat) => wantsChat(config, chat, (id) => session.chatId(id)));
        const unreadCount = chats.reduce((total, chat) => total + chat.unreadCount, 0);
        const connected = session.status.state === "connected";
        if (connected) this.status({ fill: "green", shape: "dot", text: `${unreadCount} unread in ${chats.length} chats` });
        send(Object.assign(msg, { payload: chats, whatsapp: { chatCount: chats.length, connected, unreadCount } }));
        done();
      } catch (error) {
        done(error as Error);
      }
    });
  });

  RED.nodes.registerType("whatsapp-api-media", function (this: Node, config: NodeDef & { account: string }) {
    RED.nodes.createNode(this, config);
    const session = follow(this, config.account);
    this.on("input", async (msg, send, done) => {
      try {
        if (!session) throw new Error("Choose a WhatsApp account");
        const { chatId, id } = (msg.payload ?? {}) as { chatId?: unknown; id?: unknown };
        if (typeof chatId !== "string" || typeof id !== "string") throw new Error("msg.payload needs the chatId and the id of a message");
        send(Object.assign(msg, { payload: await session.media(chatId, id) }));
        done();
      } catch (error) {
        done(error as Error);
      }
    });
  });

  // --- Editor -------------------------------------------------------------------------------------------------
  // All of it needs write permission: the QR code gives access to the account, and the chat names are private.

  const route = (work: (account: AccountNode) => unknown) => async (req: any, res: any): Promise<void> => {
    const account = accountOf(req.params.id);
    if (!account) return void res.status(404).json({ error: "This account is not deployed yet" });
    try {
      res.set("Cache-Control", "no-store").json(await work(account) ?? {});
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
    }
  };
  const allowed = RED.auth.needsPermission(PERMISSION);

  RED.httpAdmin.get("/whatsapp-api/:id/session", allowed, route(({ session }) => {
    const { detail, qr, state } = session.status;
    return { detail, qr: qr && qrImage(qr), state };
  }));
  RED.httpAdmin.get("/whatsapp-api/:id/chats", allowed, route(({ session }) =>
    session.chats().map(({ id, name, type }) => ({ id, name, type }))));
  RED.httpAdmin.post("/whatsapp-api/:id/link", allowed, route((account) => account.change(async () => {
    // Linking drops the keys of the current link, so never while that one still works
    if (!notLinked(account.session.status)) throw new Error("This account is already linked. Unlink it first");
    if (account.session.status.state !== "qr") await account.session.link();
  })));
  RED.httpAdmin.post("/whatsapp-api/:id/unlink", allowed, route((account) => account.change(() => account.session.logout())));
}
