import { isDeepStrictEqual } from "node:util"
import { Option, Schema } from "effect"
import { xmlValues, type AwsClient } from "../aws/aws-client.js"
import { isRefusal, unlessAbsent } from "../aws/aws-error.js"
import { INSTALLATION_TAG, OWN_TAG, ROLE_POLICY, type PolicyDocument, type Tags } from "./account-objects.js"
import { ForeignObject, type AccountObject } from "./foreign-object.js"

/** One role of Flywheel's, with everything that it must have and nothing more. */
export interface OwnRole {
  readonly name: string
  readonly description: string
  readonly tags: Tags
  readonly policy: PolicyDocument
}

/** Finds a role and compares it with what it must be. `trust` says who can take it, and what another trust means: a
 *  role that no longer fits, or one that is not ours to use. A role without its policy is incomplete. */
export async function inspectRole(aws: AwsClient, expected: Pick<OwnRole, "name" | "policy">, trust: { readonly document: PolicyDocument | undefined; readonly otherwise: "incomplete" | "foreign"; readonly installation?: string }): Promise<AccountObject> {
  const { name } = expected
  const role = await unlessAbsent(() => aws.iam("GetRole", { RoleName: name }), "NoSuchEntity")
  if (role === undefined) return { kind: "role", name, state: "absent" }
  if (!hasOwnTag(role)) throw notOurs(name)
  if (trust.installation !== undefined && !hasTag(role, INSTALLATION_TAG, trust.installation)) throw notOurs(name)
  const [inline, attached] = await Promise.all([aws.iam("ListRolePolicies", { RoleName: name }), aws.iam("ListAttachedRolePolicies", { RoleName: name })])
  const policies = xmlValues(inline, "member")
  const policy = policies.includes(ROLE_POLICY) ? xmlValues(await aws.iam("GetRolePolicy", { RoleName: name, PolicyName: ROLE_POLICY }), "PolicyDocument")[0] : undefined
  const trusted = isDocument(xmlValues(role, "AssumeRolePolicyDocument")[0], trust.document)
  if (!trusted && trust.otherwise === "foreign") throw new ForeignObject({ kind: "role", name }, `The role ${name} can be taken by others than Flywheel meant.`)
  if (policies.some((other) => other !== ROLE_POLICY) || xmlValues(attached, "PolicyArn").length > 0 || (policy !== undefined && !isDocument(policy, expected.policy))) {
    throw new ForeignObject({ kind: "role", name }, `The role ${name} has other permissions than Flywheel gave it.`)
  }
  return { kind: "role", name, state: trusted && policy !== undefined ? "ready" : "incomplete" }
}

/** Creates the role with its tags in one request, so that an interrupted setup leaves a role that is known as ours.
 *  Answers whether this call made it: a repeated request can find the role of its first attempt. */
export async function createRole(aws: AwsClient, expected: OwnRole, trust: PolicyDocument): Promise<boolean> {
  const tags = Object.entries(expected.tags).flatMap(([key, value], index) => [[`Tags.member.${index + 1}.Key`, key], [`Tags.member.${index + 1}.Value`, value]])
  try {
    await aws.iam("CreateRole", { RoleName: expected.name, Description: expected.description, AssumeRolePolicyDocument: JSON.stringify(trust), ...Object.fromEntries(tags) })
    return true
  } catch (error) {
    if (isRefusal(error, "EntityAlreadyExists")) return false
    throw error
  }
}

export async function writeRolePolicy(aws: AwsClient, { name, policy }: Pick<OwnRole, "name" | "policy">): Promise<void> {
  await aws.iam("PutRolePolicy", { RoleName: name, PolicyName: ROLE_POLICY, PolicyDocument: JSON.stringify(policy) })
}

/** Deletes a role with its policy. A role that is gone already is no failure. */
export async function deleteRole(aws: AwsClient, name: string): Promise<void> {
  await unlessAbsent(() => aws.iam("DeleteRolePolicy", { RoleName: name, PolicyName: ROLE_POLICY }), "NoSuchEntity")
  await unlessAbsent(() => aws.iam("DeleteRole", { RoleName: name }), "NoSuchEntity")
}

/** Deletes a role that is ours, whatever its settings are now. Throws a `ForeignObject` for one that is not ours. */
export async function deleteOwnRole(aws: AwsClient, name: string): Promise<void> {
  const role = await unlessAbsent(() => aws.iam("GetRole", { RoleName: name }), "NoSuchEntity")
  if (role === undefined) return
  if (!hasOwnTag(role)) throw notOurs(name)
  await deleteRole(aws, name)
}

const notOurs = (name: string): ForeignObject => new ForeignObject({ kind: "role", name }, `The role ${name} exists, but Flywheel did not make it.`)

/** Whether the tags of a bucket or a role hold ours. S3 writes the key of a tag before its value, and IAM after it. */
export const hasOwnTag = (xml: string): boolean => hasTag(xml, OWN_TAG.key, OWN_TAG.value)

function hasTag(xml: string, key: string, value: string): boolean {
  for (const [, tag = ""] of xml.matchAll(/<(?:member|Tag)>(.*?)<\/(?:member|Tag)>/gs)) {
    if (xmlValues(tag, "Key")[0] === key && xmlValues(tag, "Value")[0] === value) return true
  }
  return false
}

const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
/** Whether IAM's URL-encoded policy text states the same as `expected`. */
const isDocument = (encoded: string | undefined, expected: PolicyDocument | undefined): boolean =>
  encoded !== undefined && isDeepStrictEqual(Option.getOrUndefined(decodeDocument(decodeURIComponent(encoded))), expected)
