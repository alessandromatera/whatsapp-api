import { describe, expect, it } from "vitest";
import { ANNA, ANNA_PHONE, arrive, fixture, GROUP, ME, newStore, readByMe, T, text, unreadIds } from "./helpers";

describe("recorded events", () => {
  it("private chat: unread, read on the phone, answered, marked unread, opened", () => {
    const store = newStore();
    const chat = "10000000000036@lid";
    const seen = fixture("direct-live").batches.map(({ events }) => {
      store.ingest(events);
      const [found] = store.unread();
      return found ? [found.unreadCount, found.markedUnread] : null;
    });
    expect(seen).toEqual([[1, false], [2, false], null, null, null, [0, true], null]);
    expect(store.unread()).toEqual([]);

    store.ingest(arrive(text(chat, "NEW", T + 9999)));
    expect(store.unread()).toMatchObject([{ id: chat, messages: [{ id: "NEW", senderName: "Person 52" }], name: "Person 52", type: "private" }]);
  });

  it("group: three messages read together, own answers, a reaction", () => {
    const store = newStore();
    const counts = fixture("group-live").batches.map(({ events }) => {
      store.ingest(events);
      return store.unread()[0]?.unreadCount ?? 0;
    });
    // The last batch is the reaction
    expect(counts).toEqual([1, 2, 3, 0, 0, 1, 1, 0, 1, 0, 0]);
  });

  it("private chat read while the node was offline", () => {
    const store = newStore();
    const added = fixture("direct-offline").batches.flatMap(({ events }) => store.ingest(events, true));
    expect(added).toHaveLength(1);
    expect(store.unread()).toEqual([]);
  });

  it("group message received while the node was offline", () => {
    const store = newStore();
    const first = "120000000000000001@g.us";
    store.ingest(arrive(text(first, "MSG00391", 1767225800), text(first, "MSG00392", 1767225805)));
    for (const { events } of fixture("group-offline").batches) store.ingest(events, true);
    expect(unreadIds(store)).toEqual({ "120000000000000006@g.us": ["MSG00393"] });
  });

  it("link of a new device: unread counts, names, then the reads that follow", () => {
    const store = newStore();
    const { after, contactsUpsert, lidMappings, sets } = fixture("history-sync");
    for (const mapping of lidMappings) store.ingest({ "lid-mapping.update": mapping });
    store.ingest({ "contacts.upsert": contactsUpsert });
    const counts = () => Object.fromEntries(store.unread().map((chat) => [chat.name, chat.unreadCount]));
    for (const set of sets) store.ingest({ "messaging-history.set": set });

    expect(counts()).toEqual({ "Group 1": 0, "Group 4": 2, "Group 5": 27, "Person 8": 1 });
    // The phone id of the history was merged into the hidden id
    expect(store.unread().find(({ type }) => type === "private")?.id).toBe("10000000000008@lid");
    // Marked as unread by hand, so with its last message
    expect(store.unread()[0]).toMatchObject({ markedUnread: true, messages: [{ id: "MSG00001" }], name: "Group 1" });

    // The receipts name exactly the messages that were counted
    const read = new Set(after!.flatMap(({ events }) => events["message-receipt.update"]!.map(({ key }) => key.id)));
    const group5 = store.unread().find(({ name }) => name === "Group 5")!;
    expect(group5.messages.every(({ id }) => read.has(id))).toBe(true);
    for (const { events } of after!) store.ingest(events);
    expect(counts()).toEqual({ "Group 1": 0, "Person 8": 1 });
  });

  it("history chunks in any order, and repeated, give the same result", () => {
    const { lidMappings, sets } = fixture("history-sync");
    const store = newStore();
    for (const set of [...sets].reverse()) store.ingest({ "messaging-history.set": set });
    for (const set of sets.filter(({ syncType }) => syncType !== 0)) store.ingest({ "messaging-history.set": set });
    for (const mapping of lidMappings) store.ingest({ "lid-mapping.update": mapping });
    expect(store.unread().map((chat) => chat.unreadCount).sort((a, b) => a - b)).toEqual([0, 1, 2, 27]);
  });

  it("image deleted for everyone, then an album", () => {
    const store = newStore();
    const types = fixture("media-and-revoke").batches.map(({ events }) => {
      store.ingest(events);
      return store.unread()[0]?.messages.map(({ text: caption, type }) => [type, caption]) ?? [];
    });
    expect(types).toEqual([[["image", ""]], [], [], [["image", "text 259"]], [["image", "text 259"], ["image", "text 259"]]]);
  });

  it("changes from the phone's settings sync", () => {
    const store = newStore();
    for (const { events } of fixture("app-state").batches) store.ingest(events);
    expect(store.unread().map(({ id, markedUnread, messages }) => [id, markedUnread, messages])).toEqual([
      ["120000000000000001@g.us", true, []],
      ["120000000000000008@g.us", true, []]
    ]);
  });
});

describe("what counts as read", () => {
  it("a receipt that comes before its message", () => {
    const store = newStore();
    store.ingest(readByMe(ANNA, "B"));
    store.ingest(arrive(text(ANNA, "A", T), text(ANNA, "B", T + 5), text(ANNA, "C", T + 9)));
    expect(unreadIds(store)).toEqual({ [ANNA]: ["C"] });
  });

  it("everything older than a read message, but not others of the same second", () => {
    const store = newStore();
    store.ingest(arrive(text(ANNA, "A", T), text(ANNA, "B", T + 5), text(ANNA, "C", T + 5)));
    store.ingest(readByMe(ANNA, "B"));
    expect(unreadIds(store)).toEqual({ [ANNA]: ["C"] });
    store.ingest(arrive(text(ANNA, "LATE", T + 1)));
    expect(unreadIds(store)).toEqual({ [ANNA]: ["C"] });
  });

  it("not when somebody else reads", () => {
    const store = newStore();
    store.ingest(arrive(text(GROUP, "A", T, {}, { participant: ANNA })));
    store.ingest({
      "message-receipt.update": [{ key: { fromMe: false, id: "A", remoteJid: GROUP }, receipt: { readTimestamp: T, userJid: ANNA } }],
      "messages.update": [{ key: { fromMe: true, id: "MINE", remoteJid: GROUP }, update: { status: 4 } }]
    });
    expect(unreadIds(store)).toEqual({ [GROUP]: ["A"] });
  });

  it("a read folded into a message of the time offline", () => {
    const store = newStore();
    const userReceipt = [{ readTimestamp: T, userJid: "10000000000001@lid" }];
    store.ingest(arrive(text(GROUP, "A", T, { userReceipt }, { participant: ANNA })), true);
    expect(store.unread()).toEqual([]);
  });

  it("'chat read' covers everything when live, but nothing just after a reconnect", () => {
    const store = newStore();
    const chatRead = { "chats.update": [{ id: ANNA, unreadCount: 0 }] };
    store.ingest({ ...arrive(text(ANNA, "A", T)), ...chatRead }, true);
    expect(unreadIds(store)).toEqual({ [ANNA]: ["A"] });
    store.ingest(chatRead);
    expect(store.unread()).toEqual([]);
  });

  it("an own message reads the chat, an own reaction does not", () => {
    const store = newStore();
    store.ingest(arrive(text(ANNA, "A", T)));
    const reaction = { message: { reactionMessage: { key: { id: "A", remoteJid: ANNA }, text: "👍" } } };
    store.ingest(arrive(text(ANNA, "R", T + 5, reaction, { fromMe: true })));
    expect(unreadIds(store)).toEqual({ [ANNA]: ["A"] });
    store.ingest(arrive(text(ANNA, "MINE", T + 6, {}, { fromMe: true })));
    expect(store.unread()).toEqual([]);
  });

  it("the count given at link time when older messages come in a later chunk", () => {
    const store = newStore();
    const chats = [{ conversationTimestamp: T + 9, id: GROUP, name: "Family", unreadCount: 2 }];
    store.ingest({ "messaging-history.set": { chats, contacts: [], messages: [text(GROUP, "C", T + 9)], syncType: 0 } });
    // Live messages do not take part in the count
    store.ingest(arrive(text(GROUP, "LIVE", T + 20)));
    store.ingest({ "messaging-history.set": { chats: [{ id: GROUP }], contacts: [], messages: [text(GROUP, "A", T), text(GROUP, "B", T + 5)], syncType: 3 } });
    expect(unreadIds(store)).toEqual({ [GROUP]: ["B", "C", "LIVE"] });
  });
});

describe("messages", () => {
  it("returns only new ones, with chat and sender", () => {
    const store = newStore();
    store.ingest({ "groups.upsert": [{ id: GROUP, subject: "Family" } as any] });
    const message = text(GROUP, "A", T, { pushName: "Anna" }, { participant: ANNA, participantAlt: ANNA_PHONE });
    expect(store.ingest(arrive(message))).toMatchObject([{
      chat: { name: "Family", type: "group" }, date: "2026-01-01T00:06:40.000Z", senderId: ANNA, senderName: "Anna", text: "text A", type: "text"
    }]);
    expect(store.ingest(arrive(message))).toEqual([]);
    expect(store.unread()[0].unreadCount).toBe(1);
  });

  it("applies edits and fills in what could not be decrypted at first", () => {
    const store = newStore();
    store.ingest(arrive(text(ANNA, "A", T), text(ANNA, "B", T + 1, { message: undefined, messageStubType: 2 })));
    expect(store.unread()[0].messages.map(({ type }) => type)).toEqual(["text", "unavailable"]);
    store.ingest({ "messages.update": [{ key: { fromMe: false, id: "A", remoteJid: ANNA }, update: { message: { editedMessage: { message: { conversation: "edited" } } } } }] });
    store.ingest(arrive(text(ANNA, "B", T + 1)));
    expect(store.unread()[0].messages.map((message) => message.text)).toEqual(["edited", "text B"]);
  });

  it("ignores status updates and channels", () => {
    const store = newStore();
    store.ingest(arrive(text("status@broadcast", "S", T, {}, { participant: ANNA }), text("123@newsletter", "N", T)));
    expect(store.unread()).toEqual([]);
  });

  it("shows names in mentions", () => {
    const store = newStore();
    store.ingest({ "contacts.upsert": [{ id: ANNA_PHONE, lid: ANNA, name: "Anna Rossi" }] });
    store.ingest(arrive(text(GROUP, "A", T, { message: { conversation: "@10000000000050 and @99999999" } })));
    expect(store.unread()[0].messages[0].text).toBe("@Anna Rossi and @99999999");
  });

  it("reads something sensible from every recorded kind of message", () => {
    const store = newStore();
    const { messages } = fixture("message-types");
    store.ingest(arrive(...messages.map((message, index) => ({ ...message, key: { ...message.key, fromMe: false, id: `M${index}`, remoteJid: ANNA }, status: undefined }))));
    const types = store.unread()[0].messages.map(({ type }) => type).sort();
    expect(types).toEqual([
      "document", "image", "image", "poll", "poll", "sticker", "text", "text", "text", "text", "text", "text", "video", "video", "voice"
    ]);
  });
});

describe("chats and people", () => {
  it("merges the phone id and the hidden id when the link becomes known", () => {
    const store = newStore();
    store.ingest(arrive(text(ANNA_PHONE, "A", T), text(ANNA, "B", T + 1), text(GROUP, "G", T + 2, {}, { participant: ANNA_PHONE })));
    expect(store.unread()).toHaveLength(3);
    store.ingest({ "contacts.upsert": [{ id: ANNA_PHONE, lid: ANNA, name: "Anna Rossi" }] });
    expect(unreadIds(store)).toEqual({ [ANNA]: ["A", "B"], [GROUP]: ["G"] });
    expect(store.unread()[0].messages[0]).toMatchObject({ senderId: ANNA, senderName: "Anna Rossi" });
  });

  it("prefers the saved name, then the profile name, then the number", () => {
    const store = newStore();
    const name = () => store.unread()[0].name;
    store.ingest(arrive(text(ANNA, "A", T, {}, { remoteJidAlt: ANNA_PHONE })));
    expect(name()).toBe("+3900000000050");
    store.ingest({ "contacts.update": [{ id: ANNA, notify: "annina" }] });
    expect(name()).toBe("annina");
    store.ingest({ "contacts.upsert": [{ id: ANNA_PHONE, name: "Anna Rossi" }] });
    expect(name()).toBe("Anna Rossi");
  });

  it("leaves out archived and locked chats unless asked, and tells muted ones", () => {
    const store = newStore();
    store.ingest(arrive(text(ANNA, "A", T), text(GROUP, "G", T)));
    store.ingest({ "chats.lock": { id: GROUP, locked: true }, "chats.update": [{ archived: true, id: ANNA, muteEndTime: -1 }] });
    expect(store.unread()).toEqual([]);
    expect(store.unread({ includeArchived: true })).toMatchObject([{ archived: true, id: ANNA, muted: true }]);
    expect(store.unread({ includeLocked: true })).toMatchObject([{ id: GROUP, locked: true, muted: false }]);
    store.ingest({ "chats.update": [{ archived: false, id: ANNA, muteEndTime: null }] });
    expect(store.unread()).toMatchObject([{ archived: false, muted: false }]);
  });

  it("limits the messages, not the count", () => {
    const store = newStore();
    store.ingest(arrive(...[1, 2, 3, 4].map((n) => text(ANNA, `M${n}`, T + n))));
    expect(store.unread({ limitPerChat: 2 })).toMatchObject([{ messages: [{ id: "M3" }, { id: "M4" }], unreadCount: 4 }]);
  });

  it("removes old read messages and keeps old unread ones", () => {
    const store = newStore();
    store.ingest(arrive(text(ANNA, "A", T), text(GROUP, "G", T)));
    store.ingest(readByMe(ANNA, "A"));
    store.ingest({ "chats.update": [{ id: ANNA, unreadCount: -1 }] });
    store.prune((T + 8 * 86400) * 1000);
    expect(store.unread().map(({ id, messages }) => [id, messages.length])).toEqual([[GROUP, 1], [ANNA, 0]]);
  });

  it("drops the data of another account, not of the same one", () => {
    const store = newStore();
    store.ingest(arrive(text(ANNA, "A", T)));
    store.setMe({ ...ME, id: "3900000000001:58@s.whatsapp.net" });
    expect(store.unread()).toHaveLength(1);
    store.setMe({ id: "3900000000099:1@s.whatsapp.net" });
    expect(store.unread()).toEqual([]);
  });
});
