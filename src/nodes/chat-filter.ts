import type { ChatInfo } from "../whatsapp/store";

/** Settings shared by the nodes that let the user choose chats. */
export interface ChatFilterConfig {
  chatKind?: "all" | "group" | "private";
  /** Whether `chats` lists the only chats to use, or the ones to leave out. */
  chatMode?: "all" | "except" | "only";
  chats?: Array<{ id: string; name: string }>;
  includeArchived?: boolean;
  includeLocked?: boolean;
  includeMuted?: boolean;
}

/** `chatId` turns a saved id into the one the chat has now. */
export function wantsChat(config: ChatFilterConfig, chat: ChatInfo, chatId: (id: string) => string): boolean {
  if (chat.archived && !config.includeArchived) return false;
  if (chat.locked && !config.includeLocked) return false;
  if (chat.muted && config.includeMuted === false) return false;
  if (config.chatKind && config.chatKind !== "all" && chat.type !== config.chatKind) return false;
  if (config.chatMode !== "only" && config.chatMode !== "except") return true;
  const listed = (config.chats ?? []).some(({ id }) => chatId(id) === chat.id);
  return listed === (config.chatMode === "only");
}
