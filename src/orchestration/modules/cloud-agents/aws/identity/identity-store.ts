import { Redacted, Schema } from "effect"
import type { ServeLane } from "../../../../../infra/platform/cli-subprocess.js"
import { accountAuthDir, accountSecretFile } from "../../../../../infra/platform/files/paths.js"
import { lockedJsonStorePath, mutateLockedJsonStore, readLockedJsonStore, type LockedJsonStoreOptions } from "../../../../../infra/providers/auth/store/locked-json-store.js"
import { makeIdentityCertificates, type IdentityCertificates } from "./certificates.js"

/** With what one installation runs cloud machines in one account and region (ARCH-BOUNDARIES-019). */
export interface CloudIdentity extends IdentityCertificates {
  readonly trustAnchorArn: string
  readonly profileArn: string
  readonly roleArn: string
}

const StoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  /** Keyed by account and region. */
  identities: Schema.Record(Schema.String, Schema.Struct({
    authority: Schema.String,
    certificate: Schema.String,
    serial: Schema.String,
    privateKey: Schema.String,
    trustAnchorArn: Schema.String,
    profileArn: Schema.String,
    roleArn: Schema.String,
  })),
})
const decodeStore = Schema.decodeUnknownSync(StoreSchema)

export interface CloudPlace { readonly account: string; readonly region: string }

/** The private keys of one lane's cloud identities. The file is in the account's auth folder, which is owner-only and
 *  which no clone of a project and no setup of another computer copies. */
export interface CloudIdentityStore {
  /** Throws for a file that this release cannot read. */
  read(place: CloudPlace): CloudIdentity | undefined
  /** Reuses a pending key across service restarts. Only write publishes a usable identity. */
  prepare(place: CloudPlace, role: string, name: string): Promise<IdentityCertificates>
  /** The regions of `account` that have an identity. */
  regions(account: string): readonly string[]
  /** Replaces the identity of one place. Undefined forgets it. */
  write(place: CloudPlace, identity: CloudIdentity | undefined): Promise<void>
}

const keyOf = ({ account, region }: CloudPlace): string => `${account}/${region}`

export function createCloudIdentityStore(userDataRoot: string, lane: ServeLane): CloudIdentityStore {
  const options: LockedJsonStoreOptions<Map<string, CloudIdentity>> = {
    location: accountSecretFile(accountAuthDir(userDataRoot), lane === "installed" ? "cloud-agents.json" : "cloud-agents-dev.json"),
    empty: () => new Map(),
    decode: (value) => new Map(Object.entries(decodeStore(value).identities).map(([place, { certificate, serial, privateKey, ...identity }]) =>
      [place, { ...identity, key: { certificate, serial, privateKey: Redacted.make(privateKey) } }])),
    encode: (identities) => ({ version: 1, identities: Object.fromEntries([...identities].map(([place, { key, ...identity }]) =>
      [place, { ...identity, certificate: key.certificate, serial: key.serial, privateKey: Redacted.value(key.privateKey) }])) }),
  }
  const read = (): ReadonlyMap<string, CloudIdentity> => {
    const state = readLockedJsonStore(options)
    if (state.tag === "malformed") throw new Error(`This release of Flywheel cannot read ${lockedJsonStorePath(options.location)}. Move the file, then set up cloud agents again.`)
    return state.tag === "valid" ? state.value : new Map()
  }
  return {
    read(place) {
      const identity = read().get(keyOf(place))
      return identity?.trustAnchorArn ? identity : undefined
    },
    async prepare(place, role, name) {
      const key = keyOf(place)
      const existing = read().get(key)
      if (existing !== undefined) {
        if (existing.roleArn !== role) throw new Error("The stored cloud identity belongs to another installation.")
        return existing
      }
      // The account lane serializes setup. Empty ARNs mean that AWS has not issued them yet.
      const certificates = makeIdentityCertificates(name)
      await mutateLockedJsonStore(options, identities => {
        identities.set(key, { ...certificates, roleArn: role, trustAnchorArn: "", profileArn: "" })
      })
      return certificates
    },
    regions: (account) => [...read().keys()].filter((place) => place.startsWith(`${account}/`)).map((place) => place.slice(account.length + 1)),
    async write(place, identity) {
      await mutateLockedJsonStore(options, (identities) => {
        if (identity === undefined) identities.delete(keyOf(place))
        else identities.set(keyOf(place), identity)
      })
    },
  }
}
