import { Redacted } from "effect"
import { AwsError } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-error.js"
import type { OpenBucket } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import type { AwsCredentialSource } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-signature.js"
import { fakeFetch } from "../../../../helpers/fake-fetch.js"

export const ACCOUNT = "123456789012"
export const REGION = "us-west-2"
export const SESSION_SECRET = "session-secret-of-the-identity"
export const PERSON_SECRET = "secret-of-the-person"

interface Tags { [key: string]: string }
interface FakeRole { tags: Tags; trust: string; policies: Map<string, string> }
interface FakeAnchor { trustAnchorId: string; trustAnchorArn: string; name: string; enabled: boolean; source: { sourceData: { x509CertificateData: string } }; tags: Tags }
interface FakeProfile { profileId: string; profileArn: string; name: string; enabled: boolean; roleArns: string[]; tags: Tags }
interface FakeVersion { imageVersion: string; state: string; stateReason?: string; codeArtifact: { uri: string } }
/** `numbers` counts the versions that the image ever had, because AWS gives a deleted number to no other version. */
export interface FakeImage { name: string; state: string; tags: Tags; versions: FakeVersion[]; numbers?: number }
export interface FakeMachine { microvmId: string; state: string; imageArn: string; imageVersion: string; startedAt: number; endpoint: string; clientToken?: string }
interface Answer { status?: number; json?: object; xml?: string; code?: string }

/** The person's sign-in. */
export const signIn = (secretAccessKey = PERSON_SECRET): AwsCredentialSource => {
  const held = { keys: Redacted.make({ accessKeyId: "AKIDPERSON", secretAccessKey }) }
  return { current: async () => held, discard() {}, rejection: async () => new AwsError({ kind: "credentials-unavailable", profile: "p" }) }
}

const tagXml = (tags: Tags): string => Object.entries(tags).map(([key, value]) => `<Tag><Key>${key}</Key><Value>${value}</Value></Tag>`).join("")
const xmlTags = (xml: string): Tags => Object.fromEntries([...xml.matchAll(/<Key>([^<]*)<\/Key><Value>([^<]*)<\/Value>/g)].map(([, key = "", value = ""]) => [key, value]))

/** AWS as one account sees it: enough of S3, IAM, Roles Anywhere, Lambda MicroVMs, and the logs to set up, build, run,
 *  and remove. `denied` holds IAM actions that the caller lacks. */
export function fakeAws() {
  const buckets = new Map<string, { tags: Tags; access?: string; expiry?: string; versioning?: string; objects: Set<string> }>()
  const roles = new Map<string, FakeRole>()
  const anchors: FakeAnchor[] = []
  const profiles: FakeProfile[] = []
  const images = new Map<string, FakeImage>()
  const machines: FakeMachine[] = []
  const logs = new Map<string, string[]>()
  const denied = new Set<string>()
  const calls: { readonly action: string; readonly keyId: string; readonly body: string }[] = []
  /** `refusals` of the identity are still to come. While `expired`, AWS accepts no credentials that it gave the identity. */
  const sessions = { refusals: 0, given: 0, unreachable: false, expired: false }
  const hosts = new Set<string>()
  let ids = 0

  const ok = (json: NonNullable<Answer["json"]>): Answer => ({ json })
  const missing = (code: string, status = 404): Answer => ({ status, code })

  function s3(method: string, path: string[], query: URLSearchParams, body: string): readonly [string, () => Answer] {
    const [name = "", ...key] = path
    const bucket = buckets.get(name)
    if (name === "") return ["ListAllMyBuckets", () => ({ xml: [...buckets.keys()].filter((found) => found.startsWith(query.get("prefix") ?? "")).map((found) => `<Name>${found}</Name>`).join("") })]
    if (key.length > 0) return [method === "PUT" ? "PutObject" : "DeleteObject", () => {
      if (!bucket) return missing("NoSuchBucket")
      if (method === "PUT") bucket.objects.add(key.join("/"))
      else bucket.objects.delete(key.join("/"))
      return {}
    }]
    if (query.has("versioning")) return ["GetBucketVersioning", () => bucket ? { xml: bucket.versioning === undefined ? "<VersioningConfiguration/>" : `<VersioningConfiguration><Status>${bucket.versioning}</Status></VersioningConfiguration>` } : missing("NoSuchBucket")]
    const setting = query.has("tagging") ? "tagging" : query.has("publicAccessBlock") ? "access" : query.has("lifecycle") ? "expiry" : undefined
    if (setting !== undefined && method === "GET") return [{ tagging: "GetBucketTagging", access: "GetBucketPublicAccessBlock", expiry: "GetLifecycleConfiguration" }[setting], () => {
      if (!bucket) return missing("NoSuchBucket")
      const xml = setting === "tagging" ? tagXml(bucket.tags) : bucket[setting]
      return xml ? { xml } : missing({ tagging: "NoSuchTagSet", access: "NoSuchPublicAccessBlockConfiguration", expiry: "NoSuchLifecycleConfiguration" }[setting])
    }]
    if (setting !== undefined) return [setting === "access" ? "PutBucketPublicAccessBlock" : "PutLifecycleConfiguration", () => {
      if (!bucket || setting === "tagging") return missing("NoSuchBucket")
      bucket[setting] = body
      return {}
    }]
    if (method === "PUT") return ["CreateBucket", () => { buckets.set(name, { tags: xmlTags(body), objects: new Set() }); return {} }]
    if (method === "DELETE") return ["DeleteBucket", () => bucket?.objects.size ? missing("BucketNotEmpty", 409) : buckets.delete(name) ? {} : missing("NoSuchBucket")]
    return ["ListBucket", () => bucket ? { xml: [...bucket.objects].map((found) => `<Key>${found}</Key>`).join("") } : missing("NoSuchBucket")]
  }

  function iam(input: URLSearchParams): readonly [string, () => Answer] {
    const action = input.get("Action") ?? ""
    const name = input.get("RoleName") ?? ""
    const role = roles.get(name)
    return [action, () => {
      if (action === "CreateRole") {
        if (role) return missing("EntityAlreadyExists", 409)
        const tags: Tags = {}
        for (let index = 1; input.has(`Tags.member.${index}.Key`); index += 1) tags[input.get(`Tags.member.${index}.Key`) ?? ""] = input.get(`Tags.member.${index}.Value`) ?? ""
        roles.set(name, { tags, trust: input.get("AssumeRolePolicyDocument") ?? "", policies: new Map() })
        return {}
      }
      if (!role) return missing("NoSuchEntity")
      const policy = input.get("PolicyName") ?? ""
      switch (action) {
        // IAM writes the value of a tag before its key.
        case "GetRole": return { xml: `<AssumeRolePolicyDocument>${encodeURIComponent(role.trust)}</AssumeRolePolicyDocument>${Object.entries(role.tags).map(([key, value]) => `<member>\n<Value>${value}</Value>\n<Key>${key}</Key>\n</member>`).join("")}` }
        case "ListRolePolicies": return { xml: [...role.policies.keys()].map((found) => `<member>${found}</member>`).join("") }
        case "ListAttachedRolePolicies": return { xml: "" }
        case "GetRolePolicy": return { xml: `<PolicyDocument>${encodeURIComponent(role.policies.get(policy) ?? "")}</PolicyDocument>` }
        case "PutRolePolicy": role.policies.set(policy, input.get("PolicyDocument") ?? ""); return {}
        case "UpdateAssumeRolePolicy": role.trust = input.get("PolicyDocument") ?? ""; return {}
        case "DeleteRolePolicy": return role.policies.delete(policy) ? {} : missing("NoSuchEntity")
        case "DeleteRole": if (role.policies.size > 0) return missing("DeleteConflict", 409); roles.delete(name); return {}
        default: throw new Error(`the fake IAM does not know ${action}`)
      }
    }]
  }

  function rolesAnywhere(method: string, path: string[], query: URLSearchParams, body: string): readonly [string, () => Answer] {
    const [kind = "", id] = path
    const input = body === "" ? {} : JSON.parse(body)
    const tags = Object.fromEntries((input.tags ?? []).map(({ key, value }: { key: string; value: string }) => [key, value]))
    if (kind === "sessions") return ["CreateSession", () => {
      if (sessions.refusals > 0) { sessions.refusals -= 1; return { status: 403, json: { message: "Untrusted certificate. Access denied" } } }
      sessions.given += 1
      return { status: 201, json: { credentialSet: [{ credentials: { accessKeyId: `ASIA${sessions.given}`, secretAccessKey: SESSION_SECRET, sessionToken: "t", expiration: new Date(Date.now() + 3_600_000).toISOString() } }] } }
    }]
    if (kind === "ListTagsForResource") return ["ListTagsForResource", () => {
      const arn = query.get("resourceArn")
      const found = anchors.find(({ trustAnchorArn }) => trustAnchorArn === arn) ?? profiles.find(({ profileArn }) => profileArn === arn)
      return ok({ tags: Object.entries(found?.tags ?? {}).map(([key, value]) => ({ key, value })) })
    }]
    if (kind === "trustanchors" && method === "GET") return ["ListTrustAnchors", () => ok({ trustAnchors: anchors })]
    if (kind === "profiles" && method === "GET") return ["ListProfiles", () => ok({ profiles })]
    if (kind === "trustanchors") return ["CreateTrustAnchor", () => {
      const trustAnchorId = `anchor-${ids += 1}`
      const trustAnchor = { trustAnchorId, trustAnchorArn: `arn:aws:rolesanywhere:${REGION}:${ACCOUNT}:trust-anchor/${trustAnchorId}`, name: input.name, enabled: true, source: input.source, tags }
      anchors.push(trustAnchor)
      return ok({ trustAnchor })
    }]
    if (kind === "profiles") return ["CreateProfile", () => {
      const profileId = `profile-${ids += 1}`
      const profile = { profileId, profileArn: `arn:aws:rolesanywhere:${REGION}:${ACCOUNT}:profile/${profileId}`, name: input.name, enabled: true, roleArns: input.roleArns, tags }
      profiles.push(profile)
      return ok({ profile })
    }]
    if (method === "PATCH") return ["UpdateTrustAnchor", () => {
      const anchor = anchors.find(({ trustAnchorId }) => trustAnchorId === id)
      if (!anchor) return missing("ResourceNotFoundException")
      anchor.source = input.source
      return ok({})
    }]
    const remove = <T>(list: T[], match: (found: T) => boolean): Answer => {
      const at = list.findIndex(match)
      if (at < 0) return missing("ResourceNotFoundException")
      list.splice(at, 1)
      return ok({})
    }
    return kind === "trustanchor"
      ? ["DeleteTrustAnchor", () => remove(anchors, ({ trustAnchorId }) => trustAnchorId === id)]
      : ["DeleteProfile", () => remove(profiles, ({ profileId }) => profileId === id)]
  }

  const arnOf = (name: string): string => `arn:aws:lambda:${REGION}:${ACCOUNT}:microvm-image:${name}`
  function lambda(method: string, [, kind = "", id = "", part, version]: string[], query: URLSearchParams, body: string): readonly [string, () => Answer] {
    const input = body === "" ? {} : JSON.parse(body)
    const image = images.get(id)
    const building = image?.versions.some(({ state }) => state === "IN_PROGRESS") === true
    const start = (of: FakeImage, state: string): Answer => {
      of.numbers = (of.numbers ?? of.versions.length) + 1
      const imageVersion = `${of.numbers}.0`
      of.state = state
      of.versions.push({ imageVersion, state: "IN_PROGRESS", codeArtifact: input.codeArtifact })
      return ok({ imageVersion })
    }
    if (kind === "microvms") {
      const machine = machines.find(({ microvmId }) => microvmId === id)
      if (method === "GET" && id === "") return ["ListMicrovms", () => ok({ items: machines.filter(({ imageArn }) => imageArn === query.get("imageIdentifier")) })]
      if (method === "POST" && part === "auth-token") return ["CreateMicrovmAuthToken", () => ok({ authToken: { "X-aws-proxy-auth": "machine-token" } })]
      if (method === "POST") return ["RunMicrovm", () => {
        const known = machines.find(({ clientToken }) => clientToken === input.clientToken)
        if (known) return ok(known)
        const microvmId = `microvm-${ids += 1}`
        const made = { microvmId, state: "RUNNING", imageArn: input.imageIdentifier, imageVersion: input.imageVersion, startedAt: 1, endpoint: `${microvmId}.machine.test`, clientToken: input.clientToken }
        machines.push(made)
        return ok(made)
      }]
      if (!machine) return ["GetMicrovm", () => missing("ResourceNotFoundException")]
      return method === "GET" ? ["GetMicrovm", () => ok(machine)] : ["TerminateMicrovm", () => { machine.state = "TERMINATED"; return ok({}) }]
    }
    if (id === "" && method === "GET") return ["ListMicrovmImages", () => ok({ items: [...images].map(([imageArn, { name, state }]) => ({ imageArn, name, state })) })]
    if (id === "") return ["CreateMicrovmImage", () => {
      if (images.has(arnOf(input.name))) return missing("ConflictException", 409)
      const made: FakeImage = { name: input.name, state: "CREATING", tags: input.tags, versions: [] }
      images.set(arnOf(input.name), made)
      return start(made, "CREATING")
    }]
    if (!image) return ["GetMicrovmImage", () => missing("ResourceNotFoundException")]
    if (part === "versions" && version === undefined) return ["ListMicrovmImageVersions", () => {
      const items = image.versions.map((each) => ({ ...each }))
      // A deletion takes some seconds, for which one reading of the list stands.
      image.versions = image.versions.filter(({ state }) => state !== "DELETING")
      return ok({ items })
    }]
    if (part === "versions" && method === "DELETE") return ["DeleteMicrovmImageVersion", () => {
      const found = image.versions.find(({ imageVersion }) => imageVersion === version)
      if (!found) return missing("ResourceNotFoundException")
      if (image.versions.some(({ state }) => state === "DELETING")) return missing("ConflictException", 409)
      found.state = "DELETING"
      return ok({})
    }]
    if (part === "versions") return ["GetMicrovmImageVersion", () => { const found = image.versions.find(({ imageVersion }) => imageVersion === version); return found ? ok(found) : missing("ResourceNotFoundException") }]
    if (method === "GET") return ["GetMicrovmImage", () => ok({ imageArn: id, name: image.name, state: image.state, tags: image.tags })]
    if (method === "PUT") return ["UpdateMicrovmImage", () => building || image.versions.some(({ state }) => state === "DELETING") ? missing("ValidationException", 400) : image.versions.length >= 50 ? missing("ServiceQuotaExceededException", 402) : start(image, "UPDATING")]
    return ["DeleteMicrovmImage", () => {
      if (machines.some(({ imageArn, state }) => imageArn === id && state !== "TERMINATED")) return missing("ValidationException", 400)
      images.delete(id)
      return ok({})
    }]
  }

  function logGroup(action: string, body: string): readonly [string, () => Answer] {
    const { logGroupName, logGroupNamePrefix = "", logStreamNamePrefix = "", logStreamName = "", nextToken = "0" } = JSON.parse(body)
    return [action, () => {
      if (action === "DescribeLogGroups") {
        // One group a page, so a caller has to ask for the next one.
        const at = Number(nextToken)
        const names = [...new Set([...logs.keys()].map((name) => name.slice(0, name.indexOf(":"))))].filter((name) => name.startsWith(logGroupNamePrefix))
        return ok({ logGroups: names.slice(at, at + 1).map((name) => ({ logGroupName: name })), ...(at + 1 < names.length ? { nextToken: String(at + 1) } : {}) })
      }
      if (action === "DescribeLogStreams") return ok({ logStreams: [...logs.keys()].filter((name) => name.startsWith(`${logGroupName}:${logStreamNamePrefix}`)).map((name) => ({ logStreamName: name.slice(logGroupName.length + 1) })) })
      if (action === "GetLogEvents") return ok({ events: (logs.get(`${logGroupName}:${logStreamName}`) ?? []).map((message) => ({ message })) })
      if (action !== "DeleteLogGroup") throw new Error(`the fake CloudWatch Logs does not know ${action}`)
      for (const name of logs.keys()) if (name.startsWith(`${logGroupName}:`)) logs.delete(name)
      return ok({})
    }]
  }

  const fetch = fakeFetch(async (input, init) => {
    const url = new URL(String(input))
    hosts.add(url.host)
    const [service = ""] = url.host.split(".")
    const path = url.pathname.split("/").slice(1).map(decodeURIComponent)
    const method = init?.method ?? "GET"
    const body = String(init?.body ?? "")
    if (service === "pricing") {
      const groups = { "AWS-Lambda-MicroVM-Memory-GB-Second-ARM": "0.0000036667", "AWS-Lambda-MicroVM-vCPU-Second-ARM": "0.0000276944" }
      return Response.json({
        products: Object.fromEntries(Object.keys(groups).map((group) => [group, { attributes: { group } }])),
        terms: { OnDemand: Object.fromEntries(Object.entries(groups).map(([group, USD]) => [group, { term: { priceDimensions: { unit: { pricePerUnit: { USD } } } } }])) },
      })
    }
    if (service === "rolesanywhere" && path[0] === "sessions" && sessions.unreachable) throw new Error("connection refused")
    const headers = new Headers(init?.headers)
    const route = (): readonly [string, () => Answer] => {
      switch (service) {
        case "s3": return s3(method, path, url.searchParams, body)
        case "iam": return iam(new URLSearchParams(body))
        case "sts": return ["GetCallerIdentity", () => ({ xml: `<Account>${ACCOUNT}</Account>` })]
        case "rolesanywhere": return rolesAnywhere(method, path, url.searchParams, body)
        case "logs": return logGroup(headers.get("x-amz-target")?.split(".")[1] ?? "", body)
        default: return lambda(method, path, url.searchParams, body)
      }
    }
    const [action, answer] = route()
    const keyId = /Credential=([^/]+)/.exec(headers.get("authorization") ?? "")?.[1] ?? ""
    calls.push({ action: `${service}:${action}`, keyId, body })
    const { status = 200, json, xml, code }: Answer = sessions.expired && keyId.startsWith("ASIA") ? { status: 403, code: "ExpiredTokenException" } : denied.has(`${service}:${action}`) ? { status: 403, code: "AccessDeniedException" } : answer()
    if (code !== undefined) return new Response(`<Error><Code>${code}</Code><Message>refused with ${code}</Message></Error>`, { status, headers: { "x-amzn-errortype": code } })
    return json === undefined ? new Response(xml ?? "", { status }) : Response.json(json, { status })
  })

  return {
    fetch, buckets, roles, anchors, profiles, images, machines, logs, denied, calls, hosts, sessions, arnOf,
    openBucket: (({ bucket = "" }) => ({
      file: (key) => ({ writer: () => ({ write: () => 1, flush: () => 0, end: () => { buckets.get(bucket)?.objects.add(key); return 1 } }), presign: () => `https://${bucket}.test/${key}` }),
    })) satisfies OpenBucket,
    /** Ends the running build of an image. */
    endBuild(arn: string, end: "SUCCESSFUL" | "FAILED", log: readonly string[] = []) {
      const image = images.get(arn)
      const version = image?.versions.at(-1)
      if (!image || !version) throw new Error("no build runs")
      version.state = end
      if (end === "FAILED") version.stateReason = "The container image build failed."
      image.state = end === "FAILED" ? "UPDATE_FAILED" : "UPDATED"
      logs.set(`/aws/lambda-microvms/${image.name}:${version.imageVersion}/build`, [...log])
    },
  }
}
export type FakeAws = ReturnType<typeof fakeAws>
