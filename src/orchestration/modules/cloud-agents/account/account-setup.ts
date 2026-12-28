import { REGION_NAME, xmlValues, type AwsClient } from "../aws/aws-client.js"
import { AwsError, isRefusal, unlessAbsent } from "../aws/aws-error.js"
import { makeIdentityCertificates } from "../aws/identity/certificates.js"
import type { CloudIdentity } from "../aws/identity/identity-store.js"
import { BUILD_ROLE, bucketName, bucketPrefix, buildRolePolicy, buildRoleTrust, OWN_TAG, personPolicy, SERVICE_LINKED_ROLE } from "./account-objects.js"
import { ForeignObject, type AccountObject } from "./foreign-object.js"
import { createRole, deleteRole, hasOwnTag, inspectRole, writeRolePolicy } from "./iam-role.js"
import { inspectIdentity, registerIdentity } from "./identity-objects.js"

/** Why Flywheel does not set up an account. `leftBehind` names each object that this setup made and could not delete
 *  again. */
export type SetupRefusal = { readonly leftBehind: readonly string[] } & (
  /** An object has the name of ours but is not ours, or has other settings. */
  | { readonly kind: "refused"; readonly object: Pick<AccountObject, "kind" | "name">; readonly reason: string }
  /** The profile lacks a right. `policy` is what an administrator grants. */
  | { readonly kind: "rights-missing"; readonly permission: string; readonly policy: ReturnType<typeof personPolicy> }
)

/** Whose objects a setup makes: those of one installation in one account. `identity` is what this computer holds. */
export interface SetupOwner {
  readonly account: string
  readonly installation: string
  readonly identity: CloudIdentity | undefined
}

/** Finds which of the objects that a setup brings the account has, and changes nothing. */
export async function inspectAccount(aws: AwsClient, { account, installation, identity }: SetupOwner): Promise<{ readonly kind: "objects"; readonly objects: readonly AccountObject[] } | SetupRefusal> {
  return await refusing(account, async () => {
    const [bucket, role, { objects }, serviceRole] = await Promise.all([inspectBucket(aws, account), inspectBuildRole(aws, account), inspectIdentity(aws, account, installation, identity), inspectServiceRole(aws)])
    return { kind: "objects", objects: [bucket, role, objects.anchor, objects.role, objects.profile, serviceRole] }
  })
}

/** Makes the bucket, the build role, and the cloud identity, or adopts those that Flywheel made before. When it is
 *  refused on the way, it deletes what it made, so that nothing stays. */
export async function createAccountObjects(aws: AwsClient, owner: SetupOwner): Promise<{ readonly kind: "ready"; readonly identity: CloudIdentity } | SetupRefusal> {
  return setup(aws, owner, undefined, (anchor) => anchor.state === "ready" && owner.identity ? owner.identity : makeIdentityCertificates(anchor.name))
}

/** A managed installation supplies only its public authority. Never mint or replace its keys here. */
export function registerMachineObjects(aws: AwsClient, account: string, installation: string, authority: string) {
  return setup(aws, { account, installation, identity: undefined }, authority, () => ({ authority }))
}

async function setup<T extends { readonly authority: string }>(aws: AwsClient, owner: SetupOwner, managedAuthority: string | undefined, certificates: (anchor: AccountObject) => T) {
  const { account } = owner
  const undos: { readonly object: string; readonly undo: () => Promise<void> }[] = []
  const made = (object: string, undo: () => Promise<void>): void => { undos.push({ object, undo }) }
  const result = await refusing(account, async () => {
    // Everything is read first, so that a foreign object stops the setup before it makes anything.
    const [bucket, role, found] = await Promise.all([inspectBucket(aws, account), inspectBuildRole(aws, account), inspectIdentity(aws, account, owner.installation, owner.identity, managedAuthority)])
    // The build role comes first, because the right to make roles is the one that a person most often lacks. The role of
    // the identity cannot, because it names its trust anchor.
    const builder = { name: BUILD_ROLE, description: "Builds the machine images of Flywheel cloud machines", tags: { [OWN_TAG.key]: OWN_TAG.value }, policy: buildRolePolicy(account) }
    if (role.state === "absent" && await createRole(aws, builder, buildRoleTrust(account))) made(`role ${BUILD_ROLE}`, () => deleteRole(aws, BUILD_ROLE))
    if (role.state !== "ready") await writeRolePolicy(aws, builder)
    const issued = certificates(found.objects.anchor)
    const registration = await registerIdentity(aws, account, owner.installation, issued.authority, managedAuthority !== undefined, found, made)
    if (bucket.state === "absent" && await createBucket(aws, bucket.name)) made(`bucket ${bucket.name}`, async () => { await aws.s3("DeleteBucket", "DELETE", [bucket.name]) })
    if (bucket.state !== "ready") {
      await aws.s3("PutBucketPublicAccessBlock", "PUT", [bucket.name], { query: { publicAccessBlock: "" }, body: PUBLIC_ACCESS_BLOCK })
      await aws.s3("PutLifecycleConfiguration", "PUT", [bucket.name], { query: { lifecycle: "" }, body: EXPIRY })
    }
    return { kind: "ready" as const, identity: { ...issued, ...registration } }
  })
  if (result.kind === "ready") return result
  const undone = await Promise.allSettled(undos.map(({ undo }) => undo()))
  return { ...result, leftBehind: undos.filter((_undo, index) => undone[index]?.status === "rejected").map(({ object }) => object) }
}

/** The regions of this account that have Flywheel's bucket. */
export async function setUpRegions(aws: AwsClient, account: string): Promise<readonly string[]> {
  const prefix = bucketPrefix(account)
  // The buckets of all regions, which are at most one for each AWS region, so one page holds them.
  const names = xmlValues(await aws.s3("ListAllMyBuckets", "GET", [], { query: { prefix, "max-buckets": "1000" } }), "Name")
  // A person can have a bucket whose name goes on in another way.
  return names.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length)).filter((region) => REGION_NAME.test(region))
}

const NO_BUCKET_SETTING = ["NoSuchTagSet", "NoSuchPublicAccessBlockConfiguration", "NoSuchLifecycleConfiguration"] as const

/** Finds the bucket of the client's region. Throws a `ForeignObject` for one that is not as Flywheel makes it. */
async function inspectBucket(aws: AwsClient, account: string): Promise<AccountObject> {
  const name = bucketName(account, aws.region)
  const foreign = (reason: string): ForeignObject => new ForeignObject({ kind: "bucket", name }, reason)
  if (!(await setUpRegions(aws, account)).includes(aws.region)) return { kind: "bucket", name, state: "absent" }
  const setting = (permission: string, query: string): Promise<string | undefined> =>
    unlessAbsent(() => aws.s3(permission, "GET", [name], { query: { [query]: "" } }), ...NO_BUCKET_SETTING)
  const [tagging, access, expiry, versioning] = await Promise.all([
    setting("GetBucketTagging", "tagging"), setting("GetBucketPublicAccessBlock", "publicAccessBlock"), setting("GetLifecycleConfiguration", "lifecycle"), setting("GetBucketVersioning", "versioning"),
  ])
  if (!hasOwnTag(tagging ?? "")) throw foreign(`The bucket ${name} exists, but Flywheel did not make it.`)
  if (access !== undefined && /<(\w+)>false<\/\1>/.test(access)) throw foreign(`The bucket ${name} does not block all public access.`)
  if (expiry !== undefined && !endsAllAfterOneDay(expiry)) throw foreign(`The bucket ${name} has another expiry than 1 day for all its content.`)
  // S3 answers no status for a bucket that never had versioning. After a suspension the earlier versions stay.
  if (xmlValues(versioning ?? "", "Status").length > 0) throw foreign(`Versioning was turned on for the bucket ${name}, so it can keep deleted files.`)
  return { kind: "bucket", name, state: access === undefined || expiry === undefined ? "incomplete" : "ready" }
}

/** Whether a bucket's lifecycle is the one rule that `EXPIRY` states. S3 can write its empty prefix in other forms. */
function endsAllAfterOneDay(lifecycle: string): boolean {
  const only = (tag: string, value: string): boolean => xmlValues(lifecycle, tag).join(",") === value
  const [, filter = ""] = /<Filter>(.*?)<\/Filter>/s.exec(lifecycle) ?? []
  return only("Status", "Enabled") && only("Days", "1") && only("DaysAfterInitiation", "1") && only("Prefix", "") && /^\s*(?:<Prefix\s*\/>|<Prefix><\/Prefix>)?\s*$/.test(filter)
}

/** Finds the role that AWS makes for IAM Roles Anywhere. */
async function inspectServiceRole(aws: AwsClient): Promise<AccountObject> {
  const role = await unlessAbsent(() => aws.iam("GetRole", { RoleName: SERVICE_LINKED_ROLE }), "NoSuchEntity")
  return { kind: "service-linked-role", name: SERVICE_LINKED_ROLE, state: role === undefined ? "absent" : "ready" }
}

/** Finds the build role. Throws a `ForeignObject` for one that is not as Flywheel makes it. */
const inspectBuildRole = (aws: AwsClient, account: string): Promise<AccountObject> =>
  inspectRole(aws, { name: BUILD_ROLE, policy: buildRolePolicy(account) }, { document: buildRoleTrust(account), otherwise: "foreign" })

/** Turns a missing right and a foreign object into an answer. Other failures pass. */
async function refusing<T>(account: string, work: () => Promise<T>): Promise<T | SetupRefusal> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof ForeignObject) return { kind: "refused", object: error.object, reason: error.reason, leftBehind: [] }
    if (error instanceof AwsError && error.failure.kind === "permission-missing") return { kind: "rights-missing", permission: error.failure.permission, policy: personPolicy(account), leftBehind: [] }
    throw error
  }
}

/** Creates the bucket with its tag in one request, as `createRole` does. */
async function createBucket(aws: AwsClient, name: string): Promise<boolean> {
  // The oldest region refuses its own name as a location.
  const location = aws.region === "us-east-1" ? "" : `<LocationConstraint>${aws.region}</LocationConstraint>`
  try {
    await aws.s3("CreateBucket", "PUT", [name], { body: `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${location}<Tags><Tag><Key>${OWN_TAG.key}</Key><Value>${OWN_TAG.value}</Value></Tag></Tags></CreateBucketConfiguration>` })
    return true
  } catch (error) {
    if (isRefusal(error, "BucketAlreadyOwnedByYou")) return false
    if (isRefusal(error, "BucketAlreadyExists")) throw new ForeignObject({ kind: "bucket", name }, `Another AWS account has a bucket with the name ${name}.`)
    throw error
  }
}

const PUBLIC_ACCESS_BLOCK = "<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>"
const EXPIRY = "<LifecycleConfiguration><Rule><ID>expire</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration><AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>"
