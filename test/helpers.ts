import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { MessageStore } from "../src/whatsapp/store";
import type { StoreEvents } from "../src/whatsapp/store";

export interface Fixture {
  after?: Batch[];
  batches: Batch[];
  contactsUpsert: any[];
  lidMappings: Array<{ lid: string; pn: string }>;
  me: { id: string; lid: string };
  messages: any[];
  sets: any[];
}
interface Batch { at: number; events: StoreEvents }

export const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

export const ME = { id: "3900000000001:57@s.whatsapp.net", lid: "10000000000001:57@lid" };
export const ANNA = "10000000000050@lid";
export const ANNA_PHONE = "3900000000050@s.whatsapp.net";
export const GROUP = "120000000000000050@g.us";
export const T = 1767226000;

export function newStore(): MessageStore {
  const store = new MessageStore(new DatabaseSync(":memory:"));
  store.setMe(ME);
  return store;
}

/** The unread message ids of each chat, oldest first. */
export const unreadIds = (store: MessageStore): Record<string, string[]> =>
  Object.fromEntries(store.unread().map((chat) => [chat.id, chat.unreadCount ? chat.messages.map(({ id }) => id) : []]));

export const text = (chat: string, id: string, ts: number, extra: Record<string, unknown> = {}, key: Record<string, unknown> = {}): any => ({
  key: { fromMe: false, id, remoteJid: chat, ...key },
  message: { conversation: `text ${id}` },
  messageTimestamp: ts,
  ...extra
});

export const arrive = (...messages: any[]): StoreEvents => ({ "messages.upsert": { messages, type: "notify" } });

export const readByMe = (chat: string, ...ids: string[]): StoreEvents => ({
  "message-receipt.update": ids.map((id) => ({
    key: { fromMe: false, id, remoteJid: chat },
    receipt: { readTimestamp: T, userJid: "10000000000001@lid" }
  }))
});

/** Stands in for the connection of Baileys. */
export class FakeSocket {
  end = vi.fn(async () => undefined);
  groupFetchAllParticipating = vi.fn(async () => ({ [GROUP]: { id: GROUP, subject: "Family" } }));
  logout = vi.fn(async () => this.close(401));
  private handler!: (events: any) => Promise<void>;
  ev = { process: (handler: (events: any) => Promise<void>) => { this.handler = handler; } };
  constructor(readonly config: any) {}
  emit(events: any): Promise<void> { return this.handler(events); }
  close(statusCode?: number): Promise<void> {
    const error = statusCode ? Object.assign(new Error(`closed ${statusCode}`), { output: { statusCode } }) : undefined;
    return this.emit({ "connection.update": { connection: "close", lastDisconnect: { date: new Date(), error } } });
  }
  async open(): Promise<void> {
    Object.assign(this.config.auth.creds, { me: ME });
    await this.emit({ "creds.update": { me: ME } });
    await this.emit({ "connection.update": { connection: "open" } });
  }
}
