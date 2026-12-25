import { createHash } from "node:crypto";
import { Redacted } from "effect";

/** The public fingerprint of a login token, which names the token in account ids, directories, log records, and
 *  comparisons in place of the token. It has the shape of a name-based UUID, because an account id and its usage
 *  lineage are UUIDs. */
export function tokenFingerprint(token: Redacted.Redacted<string>): string {
  const hex = createHash("sha256").update(Redacted.value(token)).digest("hex");
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
