import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { authProfileId } from "../../../platform/auth-profile-id.js";
import {
  CREATE_ALERTS,
  CREATE_ALERTS_PENDING_INDEX,
  CREATE_AUTHORITY,
  CREATE_HISTORY,
  CREATE_LEASES,
  CREATE_SNAPSHOTS,
  CREATE_THRESHOLDS,
} from "./subscription-usage-store-codec.js";
import { CREATE_USAGE_RESET_IN_FLIGHT, OLDEST_USAGE_AUTHORITY_PROTOCOL_VERSION, USAGE_AUTHORITY_PROTOCOL_VERSION } from "./usage-authority-codec.js";

/** The protocol and the profile that a usage database states, or undefined when it holds no usage authority. Throws on
 *  a protocol that is not a positive integer: an integer column of SQLite also keeps a fraction or a text, and such a
 *  value is neither older nor newer than an accepted protocol. */
export function statedUsageAuthority(opened: Database): { readonly protocolVersion: number; readonly profileId: string } | undefined {
  if (opened.query("select 1 from sqlite_master where type = 'table' and name = 'subscription_usage_authority'").get() === null) return undefined;
  const row = opened.query<{ protocol_version: number; profile_id: string }, []>("select protocol_version, profile_id from subscription_usage_authority where id = 0").get();
  if (row === null || !Number.isSafeInteger(row.protocol_version) || row.protocol_version < 1) throw new Error("Usage authority metadata is malformed");
  return { protocolVersion: row.protocol_version, profileId: authProfileId(row.profile_id) };
}

/** Creates the subscription usage tables that `opened` lacks and brings its protocol version to the current one, inside
 *  the caller's immediate transaction. Protocol 7 changed only the ledger, so an accepted older database needs no change
 *  of a subscription table. Throws, before any change, on a database of another profile or of a protocol that this
 *  build does not accept. */
export function migrateSubscriptionUsageAuthority(opened: Database, profileId: string, nowMs: number): void {
  const stated = statedUsageAuthority(opened);
  if (stated === undefined) {
    opened.exec(CREATE_AUTHORITY);
    opened.query("insert into subscription_usage_authority (id, protocol_version, profile_id, revision, tracking_start, incarnation) values (0, $version, $profile, 0, $trackingStart, $incarnation)").run({ $version: USAGE_AUTHORITY_PROTOCOL_VERSION, $profile: profileId, $trackingStart: new Date(nowMs).toISOString(), $incarnation: randomUUID() });
  } else {
    if (stated.profileId !== profileId) throw new Error("Usage authority metadata does not match the active profile");
    if (stated.protocolVersion < OLDEST_USAGE_AUTHORITY_PROTOCOL_VERSION || stated.protocolVersion > USAGE_AUTHORITY_PROTOCOL_VERSION) {
      throw new Error(`Usage authority protocol ${stated.protocolVersion} is not one that this build reads (${OLDEST_USAGE_AUTHORITY_PROTOCOL_VERSION} to ${USAGE_AUTHORITY_PROTOCOL_VERSION})`);
    }
    opened.query("update subscription_usage_authority set protocol_version = $version where id = 0").run({ $version: USAGE_AUTHORITY_PROTOCOL_VERSION });
  }
  opened.exec(CREATE_SNAPSHOTS);
  opened.exec(CREATE_HISTORY);
  opened.exec(CREATE_THRESHOLDS);
  opened.exec(CREATE_ALERTS);
  opened.exec(CREATE_LEASES);
  opened.exec(CREATE_USAGE_RESET_IN_FLIGHT);
  opened.exec(CREATE_ALERTS_PENDING_INDEX);
}
