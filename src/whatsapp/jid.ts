/** WhatsApp ids: 393331234567@s.whatsapp.net (phone), 123@lid (hidden id of a person), 123@g.us (group). */

/** Drops the device part and maps the alternative servers, so one person has one id per kind. */
export function bareJid(jid: string): string {
  const at = jid.lastIndexOf("@");
  if (at < 0) return jid;
  const user = jid.slice(0, at).split(":")[0].split("_")[0];
  const server = jid.slice(at + 1);
  if (server === "c.us" || server === "hosted") return `${user}@s.whatsapp.net`;
  if (server === "hosted.lid") return `${user}@lid`;
  return `${user}@${server}`;
}

export const isGroup = (jid: string): boolean => jid.endsWith("@g.us");
export const isLid = (jid: string): boolean => jid.endsWith("@lid");
export const isPhone = (jid: string): boolean => jid.endsWith("@s.whatsapp.net");
export const isBroadcastList = (jid: string): boolean => jid.endsWith("@broadcast") && jid !== "status@broadcast";

/** Private and group chats only: no status updates, channels or broadcast lists. */
export const isChat = (jid: string): boolean => isGroup(jid) || isLid(jid) || isPhone(jid) || jid.endsWith("@bot");
