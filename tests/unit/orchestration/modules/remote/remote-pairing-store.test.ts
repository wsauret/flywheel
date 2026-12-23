import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redacted, Schema } from "effect";

import { mutateRemotePairingStore, mutateRemotePushStore, readRemotePairingStore } from "../../../../../src/orchestration/modules/remote/remote-pairing-store.js";
import { ensureRemoteIdentity, remoteIdentityFrom } from "../../../../../src/orchestration/modules/remote/pairing/remote-identity.js";
import { keyDigest, toBase64Url } from "../../../../../src/protocol/modules/remote/relay-protocol.js";

const ReleaseBase64Url = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/));
const ReleaseKeyPair = Schema.Struct({ publicKey: ReleaseBase64Url, privateKey: ReleaseBase64Url });
const decodeReleaseV2 = Schema.decodeUnknownSync(Schema.Struct({
  version: Schema.Literal(2),
  relayUrl: Schema.optionalKey(Schema.NonEmptyString),
  identity: Schema.optionalKey(ReleaseKeyPair),
  vapid: Schema.optionalKey(ReleaseKeyPair),
  devices: Schema.Array(Schema.Struct({
    id: ReleaseBase64Url,
    label: Schema.NonEmptyString,
    publicKey: ReleaseBase64Url,
    pairedAt: Schema.Number,
    pushSubscription: Schema.optionalKey(Schema.Struct({
      endpoint: Schema.String,
      expirationTime: Schema.NullOr(Schema.Number),
      keys: Schema.Struct({ p256dh: ReleaseBase64Url, auth: ReleaseBase64Url }),
    })),
  })),
}), { onExcessProperty: "error" });

/** The pairing store is a credential file: the identity key in it is what
 *  presents this account to the relay. These tests hold it to the same rules
 *  as auth.json: private on disk, redacted in memory, stable across reads,
 *  and generated exactly once. */

function withUserData<T>(run: (userDataRoot: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "flywheel-remote-store-"));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("remote pairing store", () => {
  test("concurrent first use creates one private identity and VAPID key and redacts the identity in memory", () =>
    withUserData(async (root) => {
      expect(readRemotePairingStore(root, "installed")).toEqual({ relayUrl: undefined, identity: undefined, vapid: undefined, devices: [] });
      const [first, second] = await Promise.all([ensureRemoteIdentity(root, "installed"), ensureRemoteIdentity(root, "installed")]);
      expect(second.runtimeId).toBe(first.runtimeId);
      expect(first.runtimeId).toBe(await keyDigest(first.publicKey));
      const store = readRemotePairingStore(root, "installed");
      expect(store.identity?.publicKey).toBeDefined();
      expect(store.vapid?.publicKey).toBeDefined();
      await mutateRemotePushStore(root, () => {});
      const path = join(root, "auth", "remote.json");
      if (process.platform !== "win32") {
        expect(statSync(path).mode & 0o077).toBe(0);
        expect(statSync(join(root, "auth", "remote-push.json")).mode & 0o077).toBe(0);
        expect(statSync(join(root, "auth")).mode & 0o077).toBe(0);
      }
      expect(Redacted.isRedacted(store.identity!.privateKey)).toBe(true);
      const privateKey = Redacted.value(store.identity!.privateKey);
      expect(privateKey.length).toBeGreaterThan(40);
      expect(readFileSync(path, "utf8")).toContain(privateKey);
      expect(JSON.stringify(store)).not.toContain(privateKey);
      const signature = await first.sign(new TextEncoder().encode("hello"));
      expect(signature.byteLength).toBe(64);
      // The placement id is keyed by the stored identity, so a restart that reads it again names each project the same.
      const restarted = await remoteIdentityFrom(store);
      expect(restarted.placementId("/work/tool")).toBe(first.placementId("/work/tool"));
      expect(first.placementId("/work/tool")).not.toBe(first.placementId("/work/other"));
    }));

  test("recording and revoking a device preserves the machine identity", () =>
    withUserData(async (root) => {
      const identity = await ensureRemoteIdentity(root, "installed");
      await mutateRemotePairingStore(root, "installed", (store) => {
        store.devices.push({ id: "dev1", label: "phone", publicKey: "AAAA", pairedAt: 1 });
        store.relayUrl = "wss://relay.example.test";
      });
      const paired = readRemotePairingStore(root, "installed");
      expect(paired.devices).toEqual([{ id: "dev1", label: "phone", publicKey: "AAAA", pairedAt: 1 }]);
      expect(paired.relayUrl).toBe("wss://relay.example.test");
      await mutateRemotePairingStore(root, "installed", (store) => { store.devices = store.devices.filter((device) => device.id !== "dev1"); });
      const revoked = readRemotePairingStore(root, "installed");
      expect(revoked.devices).toEqual([]);
      expect((await remoteIdentityFrom(revoked)).runtimeId).toBe(identity.runtimeId);
    }));

  test("refuses a malformed store instead of starting over", () =>
    withUserData(async (root) => {
      const path = join(root, "auth", "remote.json");
      await Bun.write(path, "{ not json");
      expect(() => readRemotePairingStore(root, "installed")).toThrow(/not valid JSON/);
      expect(readFileSync(path, "utf8")).toBe("{ not json");
    }));

  test("each lane keeps its identity and devices but shares the installed store's VAPID key", () =>
    withUserData(async (root) => {
      await mutateRemotePairingStore(root, "dev", (store) => {
        store.devices = [{ id: "dev1", label: "phone", publicKey: "a", pairedAt: 1 }];
      });
      expect(statSync(join(root, "auth", "remote-dev.json")).isFile()).toBe(true);
      expect(readRemotePairingStore(root, "dev").devices).toHaveLength(1);
      expect(readRemotePairingStore(root, "installed").devices).toEqual([]);
      const dev = await ensureRemoteIdentity(root, "dev");
      const pushKey = readRemotePairingStore(root, "installed").vapid?.publicKey;
      const [installed] = await Promise.all([ensureRemoteIdentity(root, "installed"), ensureRemoteIdentity(root, "dev")]);
      expect(dev.runtimeId).not.toBe(installed.runtimeId);
      expect(dev.placementId("/work/tool")).not.toBe(installed.placementId("/work/tool"));
      expect(pushKey).toBeDefined();
      expect(readRemotePairingStore(root, "installed").vapid?.publicKey).toBe(pushKey);
      expect(readRemotePairingStore(root, "dev").vapid).toBeUndefined();
    }));

  test.each(["installed", "dev"] as const)("a %s store that v0.1.1 wrote, with a push subscription on its device, keeps its phone and its keys", (lane) =>
    withUserData(async (root) => {
      await ensureRemoteIdentity(root, lane);
      const path = join(root, "auth", lane === "installed" ? "remote.json" : "remote-dev.json");
      const phone = { id: "phone", label: "Phone", publicKey: "AAAA", pairedAt: 1 };
      const pushSubscription = { endpoint: "https://push.test/phone", expirationTime: null, keys: { p256dh: "key", auth: "auth" } };
      // Each lane of v0.1.1 kept its own VAPID key.
      const vapid = { publicKey: "lane-key", privateKey: "lane-private" };
      const previous = decodeReleaseV2({ ...JSON.parse(readFileSync(path, "utf8")), vapid, devices: [{ ...phone, pushSubscription }] });
      await Bun.write(path, JSON.stringify(previous));

      const identity = await ensureRemoteIdentity(root, lane);

      const store = readRemotePairingStore(root, lane);
      expect(store.devices).toEqual([phone]);
      expect(store.vapid?.publicKey).toBe("lane-key");
      expect(toBase64Url(identity.publicKey)).toBe(previous.identity!.publicKey);
      // The write drops the retired field and decodes in that release too, so a rollback keeps the phones.
      const tablet = { id: "tablet", label: "Tablet", publicKey: "BBBB", pairedAt: 2 };
      await mutateRemotePairingStore(root, lane, (current) => { current.devices.push(tablet); });
      expect(decodeReleaseV2(JSON.parse(readFileSync(path, "utf8"))).devices).toStrictEqual([phone, tablet]);
    }));
});
