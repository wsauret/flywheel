import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import type { AwsClient } from "../aws/aws-client.js"
import { unlessAbsent } from "../aws/aws-error.js"
import { SESSION_SECONDS } from "../aws/identity/identity-credentials.js"
import type { CloudIdentity } from "../aws/identity/identity-store.js"
import { IDENTITY_PREFIX, identityName, identityPolicy, identityTags, identityTrust, INSTALLATION_TAG, OWN_TAG, roleArn } from "./account-objects.js"
import { ForeignObject, type AccountObject } from "./foreign-object.js"
import { createRole, deleteOwnRole, deleteRole, inspectRole, writeRolePolicy, type OwnRole } from "./iam-role.js"

const NextToken = Schema.optionalKey(Schema.NullOr(Schema.String))
const TrustAnchorSchema = Schema.Struct({
  trustAnchorId: Schema.String, trustAnchorArn: Schema.String, name: Schema.String, enabled: Schema.Boolean,
  source: Schema.Struct({ sourceData: Schema.Struct({ x509CertificateData: Schema.optionalKey(Schema.NullOr(Schema.String)) }) }),
})
const ProfileSchema = Schema.Struct({
  profileId: Schema.String, profileArn: Schema.String, name: Schema.String, enabled: Schema.Boolean,
  roleArns: Schema.Array(Schema.String),
  managedPolicyArns: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  sessionPolicy: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const TrustAnchorPageSchema = Schema.Struct({ trustAnchors: Schema.Array(TrustAnchorSchema), nextToken: NextToken })
const ProfilePageSchema = Schema.Struct({ profiles: Schema.Array(ProfileSchema), nextToken: NextToken })
const TagsSchema = Schema.Struct({ tags: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })) })
const NothingSchema = Schema.Struct({})

type TrustAnchor = typeof TrustAnchorSchema.Type
type Profile = typeof ProfileSchema.Type

/** What AWS holds of one cloud identity. IAM Roles Anywhere lets several anchors and profiles have one name. */
interface FoundIdentity {
  readonly objects: { readonly anchor: AccountObject; readonly role: AccountObject; readonly profile: AccountObject }
  readonly anchor?: TrustAnchor
  readonly profile?: Profile
}

const identityRole = (account: string, region: string, installation: string): OwnRole => {
  const name = identityName(installation, region)
  return { name, description: "Runs Flywheel cloud machines and builds their images", tags: identityTags(installation), policy: identityPolicy(account, region) }
}

/** Finds the cloud identity of an installation in the client's region, and changes nothing. `own` is the identity that
 *  this computer holds: an anchor with another certificate is ours but no longer fits. */
export async function inspectIdentity(aws: AwsClient, account: string, installation: string, own: CloudIdentity | undefined, managedAuthority?: string): Promise<FoundIdentity> {
  const name = identityName(installation, aws.region)
  const [anchors, profiles] = await Promise.all([listTrustAnchors(aws), listProfiles(aws)])
  const managed = managedAuthority !== undefined
  const matches = anchors.filter((found) => found.name === name)
  if (managed && matches.some(anchor => certificateText(anchor.source.sourceData.x509CertificateData) !== certificateText(managedAuthority))) {
    throw new ForeignObject({ kind: "trust-anchor", name }, `A different certificate is already registered for ${name}.`)
  }
  const anchor = await requireOwn(aws, "trust-anchor", matches, ({ trustAnchorArn }) => trustAnchorArn, ({ trustAnchorArn }) => trustAnchorArn === own?.trustAnchorArn, managed ? installation : undefined)
  const profile = await requireOwn(aws, "profile", profiles.filter((found) => found.name === name), ({ profileArn }) => profileArn, ({ profileArn }) => profileArn === own?.profileArn, managed ? installation : undefined)
  if (anchor?.enabled === false) throw new ForeignObject({ kind: "trust-anchor", name }, `The trust anchor ${name} is turned off in IAM Roles Anywhere. Turn it on there, or delete it.`)
  if (profile !== undefined && !(profile.enabled && isDeepStrictEqual(profile.roleArns, [roleArn(account, name)]) && !profile.managedPolicyArns?.length && !profile.sessionPolicy)) {
    throw new ForeignObject({ kind: "profile", name }, `The profile ${name} in IAM Roles Anywhere is turned off or has other settings than Flywheel gave it.`)
  }
  // The role names its trust anchor, so a new anchor needs a new trust. Only this installation has a role of this name.
  const role = await inspectRole(aws, identityRole(account, aws.region, installation), { document: anchor && identityTrust(name, anchor.trustAnchorArn), otherwise: managed ? "foreign" : "incomplete", ...(managed ? { installation } : {}) })
  const fits = managed || anchor !== undefined && own !== undefined && anchor.trustAnchorArn === own.trustAnchorArn && certificateText(anchor.source.sourceData.x509CertificateData) === certificateText(own.authority)
  return {
    objects: {
      anchor: { kind: "trust-anchor", name, state: anchor === undefined ? "absent" : fits ? "ready" : "incomplete" },
      role,
      profile: { kind: "profile", name, state: profile === undefined ? "absent" : "ready" },
    },
    ...(anchor === undefined ? {} : { anchor }),
    ...(profile === undefined ? {} : { profile }),
  }
}

/** Installs a public authority. Only a local setup may replace existing trust. */
export async function registerIdentity(aws: AwsClient, account: string, installation: string, authority: string, managed: boolean, found: FoundIdentity, made: (object: string, undo: () => Promise<void>) => void) {
  const role = identityRole(account, aws.region, installation)
  const { name } = role
  const tags = Object.entries(role.tags).map(([key, value]) => ({ key, value }))
  const source = { sourceType: "CERTIFICATE_BUNDLE", sourceData: { x509CertificateData: authority } }

  const createTrustAnchor = async (): Promise<string> => {
    const { trustAnchor } = await aws.rolesAnywhere("CreateTrustAnchor", "POST", ["trustanchors"], Schema.Struct({ trustAnchor: TrustAnchorSchema }), { body: { name, enabled: true, source, tags } })
    made(`trust anchor ${name}`, () => deleteTrustAnchor(aws, trustAnchor.trustAnchorId))
    return trustAnchor.trustAnchorArn
  }
  const createProfile = async (): Promise<string> => {
    const { profile } = await aws.rolesAnywhere("CreateProfile", "POST", ["profiles"], Schema.Struct({ profile: ProfileSchema }), { body: { name, enabled: true, roleArns: [roleArn(account, name)], durationSeconds: SESSION_SECONDS, tags } })
    made(`profile ${name}`, () => deleteProfile(aws, profile.profileId))
    return profile.profileArn
  }

  if (!managed && found.anchor !== undefined && found.objects.anchor.state === "incomplete") {
    await aws.rolesAnywhere("UpdateTrustAnchor", "PATCH", ["trustanchor", found.anchor.trustAnchorId], NothingSchema, { body: { source } })
  }
  const trustAnchorArn = found.anchor?.trustAnchorArn ?? await createTrustAnchor()
  if (found.objects.role.state !== "ready") {
    const trust = identityTrust(name, trustAnchorArn)
    if (found.objects.role.state === "absent" && await createRole(aws, role, trust)) made(`role ${name}`, () => deleteRole(aws, name))
    else if (!managed) await aws.iam("UpdateAssumeRolePolicy", { RoleName: name, PolicyDocument: JSON.stringify(trust) })
    else if (found.objects.role.state === "absent") {
      // A simultaneous setup may have created the role against a different anchor.
      throw new ForeignObject({ kind: "role", name }, `The role ${name} changed during setup. Repeat setup.`)
    }
    await writeRolePolicy(aws, role)
  }
  const profileArn = found.profile?.profileArn ?? await createProfile()
  return { trustAnchorArn, profileArn, roleArn: roleArn(account, name) }
}

/** The names of Flywheel's cloud identities in the client's region, with the installation that made each. */
export async function listIdentities(aws: AwsClient): Promise<readonly { readonly name: string; readonly installation: string | undefined }[]> {
  const [anchors, profiles] = await Promise.all([listTrustAnchors(aws), listProfiles(aws)])
  const found = new Map<string, string | undefined>()
  for (const { name, arn } of [...anchors.map((anchor) => ({ name: anchor.name, arn: anchor.trustAnchorArn })), ...profiles.map((profile) => ({ name: profile.name, arn: profile.profileArn }))]) {
    if (!name.startsWith(IDENTITY_PREFIX) || found.has(name)) continue
    const tags = await readTags(aws, arn)
    if (tags.get(OWN_TAG.key) === OWN_TAG.value) found.set(name, tags.get(INSTALLATION_TAG))
  }
  return [...found].map(([name, installation]) => ({ name, installation }))
}

/** Deletes every object of one cloud identity. The trust anchor goes last, because it is what a repeated removal finds. */
export async function removeIdentity(aws: AwsClient, name: string): Promise<void> {
  const [anchors, profiles] = await Promise.all([listTrustAnchors(aws), listProfiles(aws)])
  const ours = async (arn: string): Promise<boolean> => (await readTags(aws, arn)).get(OWN_TAG.key) === OWN_TAG.value
  for (const profile of profiles) if (profile.name === name && await ours(profile.profileArn)) await deleteProfile(aws, profile.profileId)
  await deleteOwnRole(aws, name)
  for (const anchor of anchors) if (anchor.name === name && await ours(anchor.trustAnchorArn)) await deleteTrustAnchor(aws, anchor.trustAnchorId)
}

/** The first of `found`, or the one that this computer uses. Throws when one of them is not ours. */
async function requireOwn<T extends { readonly name: string }>(aws: AwsClient, kind: AccountObject["kind"], found: readonly T[], arnOf: (object: T) => string, isUsed: (object: T) => boolean, installation?: string): Promise<T | undefined> {
  for (const object of found) {
    const tags = await readTags(aws, arnOf(object))
    if (installation !== undefined && tags.get(INSTALLATION_TAG) !== installation) throw new ForeignObject({ kind, name: object.name }, `The ${kind} ${object.name} belongs to another installation.`)
    if (tags.get(OWN_TAG.key) !== OWN_TAG.value) throw new ForeignObject({ kind, name: object.name }, `IAM Roles Anywhere has a ${kind === "profile" ? "profile" : "trust anchor"} ${object.name}, but Flywheel did not make it.`)
  }
  return found.find(isUsed) ?? found[0]
}

const readTags = async (aws: AwsClient, resourceArn: string): Promise<ReadonlyMap<string, string>> =>
  new Map((await aws.rolesAnywhere("ListTagsForResource", "GET", ["ListTagsForResource"], TagsSchema, { query: { resourceArn } })).tags.map(({ key, value }) => [key, value]))

async function deleteTrustAnchor(aws: AwsClient, id: string): Promise<void> {
  await unlessAbsent(() => aws.rolesAnywhere("DeleteTrustAnchor", "DELETE", ["trustanchor", id], NothingSchema), "ResourceNotFoundException")
}
async function deleteProfile(aws: AwsClient, id: string): Promise<void> {
  await unlessAbsent(() => aws.rolesAnywhere("DeleteProfile", "DELETE", ["profile", id], NothingSchema), "ResourceNotFoundException")
}

async function listTrustAnchors(aws: AwsClient): Promise<readonly TrustAnchor[]> {
  const all: TrustAnchor[] = []
  for (let next: string | null | undefined; ;) {
    const page: typeof TrustAnchorPageSchema.Type = await aws.rolesAnywhere("ListTrustAnchors", "GET", ["trustanchors"], TrustAnchorPageSchema, { query: next ? { nextToken: next } : {} })
    all.push(...page.trustAnchors)
    if (!page.nextToken) return all
    next = page.nextToken
  }
}

async function listProfiles(aws: AwsClient): Promise<readonly Profile[]> {
  const all: Profile[] = []
  for (let next: string | null | undefined; ;) {
    const page: typeof ProfilePageSchema.Type = await aws.rolesAnywhere("ListProfiles", "GET", ["profiles"], ProfilePageSchema, { query: next ? { nextToken: next } : {} })
    all.push(...page.profiles)
    if (!page.nextToken) return all
    next = page.nextToken
  }
}

/** A PEM certificate without its line breaks, which AWS can change. */
const certificateText = (pem: string | null | undefined): string => (pem ?? "").replace(/\s/g, "")
