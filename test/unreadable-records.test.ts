import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { proto } from "@whiskeysockets/baileys";
import { afterEach, describe, expect, it, vi } from "vitest";
import { skipUnreadableRecords } from "../src/whatsapp/unreadable-records";

const ID = Buffer.from([0, 0, 0, 1, 2, 3]);
const right = randomBytes(32);
const wrong = randomBytes(32);

function record(key: Uint8Array, operation = 0): proto.ISyncdRecord {
  const macKey = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "WhatsApp Mutation Keys", 160)).subarray(64, 96);
  const encrypted = randomBytes(48);
  const mac = createHmac("sha512", macKey)
    .update(Buffer.concat([Buffer.from([operation + 1]), ID, encrypted, Buffer.from([0, 0, 0, 0, 0, 0, 0, 7])])).digest();
  return { index: { blob: randomBytes(32) }, keyId: { id: ID }, value: { blob: Buffer.concat([encrypted, mac.subarray(0, 32)]) } };
}

const readSnapshot = (...records: proto.ISyncdRecord[]) => proto.SyncdSnapshot.decode(proto.SyncdSnapshot.encode({ records }).finish()).records.length;
const readPatch = (...mutations: proto.ISyncdMutation[]) => proto.SyncdPatch.decode(proto.SyncdPatch.encode({ mutations }).finish()).mutations.length;

describe("skipUnreadableRecords", () => {
  let remove: (() => void) | undefined;
  afterEach(() => remove?.());

  it("drops only the records that no known key can read", () => {
    const onSkip = vi.fn();
    remove = skipUnreadableRecords(() => [right], onSkip);
    expect(readSnapshot(record(right), record(wrong), record(right))).toBe(2);
    expect(readPatch({ operation: 0, record: record(right) }, { operation: 1, record: record(right, 1) }, { operation: 0, record: record(wrong) })).toBe(2);
    expect(onSkip).toHaveBeenCalledTimes(2);
  });

  it("accepts any stored version of the key", () => {
    remove = skipUnreadableRecords(() => [wrong, right], vi.fn());
    expect(readSnapshot(record(right), record(wrong))).toBe(2);
  });

  it("keeps everything while the key is missing, so that Baileys asks for it", () => {
    remove = skipUnreadableRecords(() => [], vi.fn());
    expect(readSnapshot(record(right), record(wrong))).toBe(2);
  });

  it("does nothing after it was removed", () => {
    skipUnreadableRecords(() => [right], vi.fn())();
    expect(readSnapshot(record(wrong))).toBe(1);
  });
});
