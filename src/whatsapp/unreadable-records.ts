import { createHmac, hkdfSync } from "node:crypto";
import { proto } from "@whiskeysockets/baileys";

/** Every version of the shared key with this id (base64), or an empty list when it is not known yet. */
export type KeyLookup = (keyId: string) => Uint8Array[];

const REMOVE = proto.SyncdMutation.SyncdOperation.REMOVE;
const lookups = new Set<KeyLookup>();
let installed = false;

/** Whether the record's checksum matches the key. Without a match the key can never decrypt it. */
function matches(record: proto.ISyncdRecord, operation: number, keyId: Buffer, key: Uint8Array): boolean {
  const blob = Buffer.from(record.value!.blob!);
  // Fourth part of the expanded key: the value checksum key
  const macKey = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "WhatsApp Mutation Keys", 160)).subarray(64, 96);
  const associated = Buffer.concat([Buffer.from([operation === REMOVE ? 2 : 1]), keyId]);
  const length = Buffer.alloc(8);
  length[7] = associated.length;
  const mac = createHmac("sha512", macKey).update(associated).update(blob.subarray(0, -32)).update(length).digest().subarray(0, 32);
  return mac.equals(blob.subarray(-32));
}

function readable(record: proto.ISyncdRecord | null | undefined, operation: number): boolean {
  const id = record?.keyId?.id;
  if (!record || !id?.length || (record.value?.blob?.length ?? 0) <= 32) return true;
  const keyId = Buffer.from(id);
  const keys = [...lookups].flatMap((lookup) => lookup(keyId.toString("base64")));
  // A key that is still missing is a different case: Baileys asks for it and tries again
  return keys.length === 0 || keys.some((key) => matches(record, operation, keyId, key));
}

/**
 * Works around a Baileys 7.3.0 problem: a single chat setting (read, archived, muted...) encrypted with a wrong
 * key makes it discard the settings of ALL chats, on every sync ("decryption failed"). Some accounts have a few
 * old records like that. This drops only those records, while the data is decoded.
 *
 * Returns a function that removes the lookup again.
 */
export function skipUnreadableRecords(lookup: KeyLookup, onSkip: (count: number) => void): () => void {
  lookups.add(lookup);
  if (!installed) {
    installed = true;
    const wrap = <T extends object>(type: { decode(...args: any[]): T }, clean: (value: T) => number): void => {
      const decode = type.decode;
      type.decode = function (this: unknown, ...args: unknown[]): T {
        const value = decode.apply(this, args);
        const skipped = clean(value);
        if (skipped) reportSkipped(skipped);
        return value;
      };
    };
    const cleanMutations = (value: { mutations?: proto.ISyncdMutation[] | null }): number => {
      const all = value.mutations ?? [];
      const kept = all.filter(({ operation, record }) => readable(record, operation ?? 0));
      if (kept.length < all.length) value.mutations = kept;
      return all.length - kept.length;
    };
    wrap(proto.SyncdSnapshot, (value) => {
      const all = value.records ?? [];
      const kept = all.filter((record) => readable(record, 0));
      if (kept.length < all.length) value.records = kept;
      return all.length - kept.length;
    });
    wrap(proto.SyncdPatch, cleanMutations);
    wrap(proto.SyncdMutations, cleanMutations);
  }
  reporters.add(onSkip);
  return () => {
    lookups.delete(lookup);
    reporters.delete(onSkip);
  };
}

const reporters = new Set<(count: number) => void>();
const reportSkipped = (count: number): void => reporters.forEach((report) => report(count));
