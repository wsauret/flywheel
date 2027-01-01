import { createPrivateKey, X509Certificate } from "node:crypto"
import { describe, expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { createAwsCli } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-cli.js"
import { createAwsCliCredentials } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-cli-credentials.js"
import { createAwsClient } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import { AwsError, type AwsFailure } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-error.js"
import { signAwsRequest, type AwsCredentialSource, type AwsRequest } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-signature.js"
import { shareFile } from "../../../../../src/orchestration/modules/cloud-agents/aws/shared-file.js"
import { makeIdentityCertificates } from "../../../../../src/orchestration/modules/cloud-agents/aws/identity/certificates.js"
import { createCloudIdentityCredentials } from "../../../../../src/orchestration/modules/cloud-agents/aws/identity/identity-credentials.js"
import type { OwnedCommandResult } from "../../../../../src/infra/owned-command.js"
import { fakeFetch } from "../../../../helpers/fake-fetch.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../../helpers/owned-command-fake.js"
import { ACCOUNT, fakeAws, REGION, signIn } from "./_fake-aws.js"

const signal = new AbortController().signal
const failureOf = async (work: Promise<unknown>): Promise<AwsFailure> => {
  const error = await work.then(() => { throw new Error("it did not fail") }, (reason: unknown) => reason)
  if (!(error instanceof AwsError)) throw error
  return error.failure
}

describe("AWS Signature Version 4", () => {
  // The keys, the time, and the signatures are those of AWS's published test suite.
  const vectors: readonly (readonly [name: string, request: Omit<AwsRequest, "host"> & { readonly sessionToken?: string }, signature: string])[] = [
    ["get-vanilla", { method: "GET" }, "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"],
    ["get-vanilla-query-order-key-case", { method: "GET", query: { Param2: "value2", Param1: "value1" } }, "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500"],
    ["get-unreserved", { method: "GET", path: ["-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"] }, "07ef7494c76fa4850883e2b006601f940f8a34d404d0cfa977f52a65bbf5f24f"],
    ["post-vanilla-query", { method: "POST", query: { Param1: "value1" } }, "28038455d6de14eafc1f9222cf5aa6f1a96197d7deb8263271d420d138af7f11"],
    ["post-x-www-form-urlencoded", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "Param1=value1" }, "ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a"],
    ["post-sts-header-before", { method: "POST", sessionToken: "AQoDYXdzEPT//////////wEXAMPLEtc764bNrC9SAPBSM22wDOk4x4HIZ8j4FZTwdQWLWsKWHGBuFqwAeMicRXmxfpSPfIeoIYRqTflfKD8YUuwthAx7mSEI/qkPpKPi/kMcGdQrmGdeehM4IC1NtBmUpp2wUE8phUZampKsburEDy0KPkyQDYwT7WZ0wq5VSXDvp75YU9HFvlRd8Tx6q6fE8YQcHNVXAkiY9q6d+xo0rKwT38xVqr7ZD0u0iPPkUL64lIZbqBAz+scqKmlzm8FDrypNC9Yjc8fPOLn9FX9KSYvKTr4rvx3iSIlTJabIQwj2ICCR/oLxBA==" }, "85d96828115b5dc0cfc3bd16ad9e210dd772bbebba041836c64533a82be05ead"],
  ]
  test.each(vectors)("signs %s as AWS does", (_name, { sessionToken, ...request }, signature) => {
    const keys = Redacted.make({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", ...(sessionToken === undefined ? {} : { sessionToken }) })
    const { headers } = signAwsRequest({ host: "example.amazonaws.com", ...request }, { keys }, { service: "service", region: "us-east-1" }, new Date("2015-08-30T12:36:00Z"))
    expect(headers.authorization).toEndWith(`Signature=${signature}`)
  })
})

describe("the AWS client", () => {
  function client(answers: readonly (Response | Error)[], source = signIn()) {
    const left = [...answers]
    const waits: number[] = []
    let requests = 0
    const aws = createAwsClient({
      credentials: source, region: REGION, signal, sleep: async (ms) => { waits.push(ms) },
      fetch: fakeFetch(async () => { requests += 1; const next = left.length > 1 ? left.shift() : left[0]; if (next instanceof Error || next === undefined) throw next; return next.clone() }),
    })
    return { aws, waits, requests: () => requests }
  }
  const lambdaRefusal = (status: number, code: string, message = "m") => Response.json({ message }, { status, headers: { "x-amzn-errortype": `${code}:http://internal.amazon.com/` } })
  const list = (aws: ReturnType<typeof createAwsClient>) => aws.lambda("ListMicrovms", "GET", ["microvms"], Schema.Struct({ items: Schema.Array(Schema.Unknown) }))

  test.each<[string, Response, AwsFailure]>([
    ["a missing right, named by AWS", lambdaRefusal(403, "AccessDeniedException", "User: x is not authorized to perform: lambda:PassNetworkConnector on resource: y"), { kind: "permission-missing", permission: "lambda:PassNetworkConnector" }],
    ["a missing right without its name", lambdaRefusal(403, "AccessDenied"), { kind: "permission-missing", permission: "lambda:ListMicrovms" }],
    ["a limit of the account", lambdaRefusal(402, "ServiceQuotaExceededException"), { kind: "quota-exceeded", permission: "lambda:ListMicrovms", detail: "m" }],
    ["a wrong request", lambdaRefusal(400, "ValidationException"), { kind: "refused", permission: "lambda:ListMicrovms", status: 400, code: "ValidationException", detail: "m" }],
  ])("answers %s at once", async (_name, response, failure) => {
    const { aws, requests } = client([response])
    expect(await failureOf(list(aws))).toEqual(failure)
    expect(requests()).toBe(1)
  })

  test("repeats a throttled call, a fault, and a lost connection with growing waits, and stops", async () => {
    const recovered = client([lambdaRefusal(429, "ThrottlingException"), lambdaRefusal(500, "ServiceException"), new Error("reset"), Response.json({ items: [] })])
    expect(await list(recovered.aws)).toEqual({ items: [] })
    expect(recovered.waits).toHaveLength(3)
    const down = client([lambdaRefusal(503, "ServiceException", "down")])
    expect(await failureOf(list(down.aws))).toEqual({ kind: "service-fault", permission: "lambda:ListMicrovms", detail: "down" })
    expect(down.requests()).toBe(8)
    expect(Math.max(...down.waits)).toBeLessThanOrEqual(5_000)
  })

  test("asks once for new credentials when AWS rejects the held ones, and never quotes the answer's token", async () => {
    let given = 0
    let discarded = 0
    const source: AwsCredentialSource = {
      async current() {
        given += 1
        return { keys: Redacted.make({ accessKeyId: `A${given}`, secretAccessKey: "s" }) }
      },
      discard() { discarded += 1 },
      rejection: async () => new AwsError({ kind: "identity-refused", account: ACCOUNT, region: REGION, detail: "gone" }),
    }
    const { aws } = client([new Response("<Error><Code>InvalidToken</Code><Message>bad</Message><Token-0>THE-TOKEN</Token-0></Error>", { status: 400 })], source)
    const error = await aws.s3("ListBucket", "GET", ["b"]).catch((reason: unknown) => reason)
    expect(error).toMatchObject({ failure: { kind: "identity-refused" } })
    expect([given, discarded]).toEqual([2, 2])
    expect(JSON.stringify(error) + String(error)).not.toContain("THE-TOKEN")
  })

  test("a region that the account has not turned on is no expired sign-in, and a refused sign-in stays one", async () => {
    const source: AwsCredentialSource = { ...signIn(), rejection: async () => new AwsError({ kind: "credentials-unavailable", profile: "work" }) }
    const refused = () => new Response("<Error><Code>InvalidClientTokenId</Code><Message>The security token included in the request is invalid</Message></Error>", { status: 403 })
    const accountIn = (region: string, accepts: (host: string) => boolean) => failureOf(createAwsClient({
      credentials: source, region, signal,
      fetch: fakeFetch(async (input) => accepts(new URL(String(input)).host) ? new Response(`<Account>${ACCOUNT}</Account>`) : refused()),
    }).account())
    expect(await accountIn("ap-southeast-7", (host) => host === "sts.us-east-1.amazonaws.com")).toEqual({ kind: "region-off", region: "ap-southeast-7" })
    expect(await accountIn("ap-southeast-7", () => false)).toEqual({ kind: "credentials-unavailable", profile: "work" })
  })

  test.each(["flush", "end"] as const)("an abort ends an upload whose %s does not answer", async (stuck) => {
    const stop = new AbortController()
    const waiting = Promise.withResolvers<void>()
    const never = () => { waiting.resolve(); return new Promise<number>(() => {}) }
    const aws = createAwsClient({
      credentials: signIn(), region: REGION, signal: stop.signal, fetch: fakeFetch(async () => new Response()),
      openBucket: () => ({ file: () => ({ presign: () => "", writer: () => ({ write: () => 1, flush: () => 0, end: () => 1, [stuck]: never }) }) }),
    })
    const upload = aws.upload("b", "k", new Blob(["zip"])).catch((reason: unknown) => reason)
    await waiting.promise
    const reason = new Error("Flywheel is stopping.")
    stop.abort(reason)
    expect(await upload).toBe(reason)
  })

  test.each(["ConnectionRefused", "ConnectionClosed", "DNSResolveFailed"])("a shared file waits while its upload ends with %s", async (code) => {
    let down = true
    const said: boolean[] = []
    const waited: number[] = []
    const aws = createAwsClient({
      credentials: signIn(), region: REGION, signal: new AbortController().signal, sleep: async () => {}, fetch: fakeFetch(async () => new Response()),
      openBucket: () => ({ file: () => ({ presign: () => "address", writer: () => ({ write: () => 1, flush: () => 0, end: () => {
        if (down) throw Object.assign(new Error("an unexpected error has occurred"), { code })
        return 1
      } }) }) }),
    })
    const shared = await shareFile(aws, "b", new Blob(["pack"]), {
      signal: new AbortController().signal, onAwsWait: (waits) => { said.push(waits) },
      sleep: async (ms) => { waited.push(ms); down = waited.length < 3 },
    })
    expect(shared.address).toBe("address")
    expect(waited).toHaveLength(3)
    expect(said).toEqual([true, false])
  })

  test("each share of the same file gets its own key and is deleted after use or a signing failure", async () => {
    const fake = fakeAws()
    const bucket = "machine-files"
    const objects = new Set<string>()
    fake.buckets.set(bucket, { tags: {}, objects })
    const aws = createAwsClient({ credentials: signIn(), region: REGION, signal, fetch: fake.fetch, openBucket: fake.openBucket })
    const file = new Blob(["abc"])
    {
      await using shared = await shareFile(aws, bucket, file, { signal: new AbortController().signal })
      const [key] = objects
      if (key === undefined) throw new Error("The first share left no object in the bucket.")
      expect(key).toMatch(/^[0-9a-f]{64}$/)
      expect(shared.address).toBe(`https://${bucket}.test/${key}`)
      expect(shared.sha256).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")

      const failure = new Error("could not sign")
      const address = async () => {
        expect(objects.size).toBe(2)
        throw failure
      }
      await expect(shareFile({ ...aws, address }, bucket, file, { signal: new AbortController().signal })).rejects.toBe(failure)
      expect([...objects]).toEqual([key])
    }
    expect(objects.size).toBe(0)
  })

  test("refuses a region that would change the host", () => {
    expect(() => createAwsClient({ credentials: signIn(), region: "x.evil.test/", signal })).toThrow("not the name of an AWS region")
  })
})

describe("the person's sign-in from the AWS CLI", () => {
  const exported = (expiration: string) => ownedCommandResult(JSON.stringify({ Version: 1, AccessKeyId: "AKID", SecretAccessKey: "CLI-SECRET", SessionToken: "t", Expiration: expiration }))
  const cliError = (exitCode: number, stderr: string): OwnedCommandResult => ({ ...ownedCommandResult("", exitCode), stderr })
  function cli(answer: (args: string) => OwnedCommandResult, installed = true) {
    const { run, calls } = fakeOwnedCommandRunner(async ([, ...args]) => answer(args.join(" ")))
    let now = Date.parse("2026-01-01T00:00:00Z")
    const awsCli = createAwsCli({ run, loginShellPath: () => "/login/bin", which: (program, path) => installed && path === "/login/bin" ? `/login/bin/${program}` : null })
    const source = createAwsCliCredentials(awsCli, "work", () => now)
    return { source, calls, advance: (ms: number) => { now += ms } }
  }

  test("shares one run, holds the credentials redacted, and asks again before they expire", async () => {
    const { source, calls, advance } = cli(() => exported("2026-01-01T01:00:00Z"))
    const [first, second] = await Promise.all([source.current(), source.current()])
    expect(second).toBe(first)
    expect(calls.map(({ command }) => command)).toEqual([["/login/bin/aws", "configure", "export-credentials", "--format", "process", "--profile=work"]])
    expect(Bun.inspect(first) + JSON.stringify(first)).not.toContain("CLI-SECRET")
    advance(54 * 60_000)
    await source.current()
    expect(calls).toHaveLength(1)
    advance(2 * 60_000)
    await source.current()
    expect(calls).toHaveLength(2)
  })

  test("names each reason why there are none", async () => {
    expect(await failureOf(cli(() => exported(""), false).source.current())).toEqual({ kind: "cli-missing" })
    expect(await failureOf(cli(() => cliError(253, "aws: [ERROR]: Unable to retrieve credentials: The config profile (work) could not be found")).source.current())).toEqual({ kind: "profile-unknown", profile: "work" })
    const other = await cli(() => cliError(1, "helper printed CLI-SECRET")).source.current().catch((reason: unknown) => reason)
    expect(other).toMatchObject({ failure: { kind: "credentials-unavailable", profile: "work" } })
    expect(String(other)).not.toContain("CLI-SECRET")
  })

  test("names the source profile whose sign-in repairs an expired one", async () => {
    const settings = new Map([["configure get source_profile --profile=work", "root"]])
    const expired = (settingsOf: ReadonlyMap<string, string>) => cli((args) => args.includes("export-credentials")
      ? cliError(255, "aws: [ERROR]: Error loading SSO Token: Token for s does not exist")
      : settingsOf.has(args) ? ownedCommandResult(`${settingsOf.get(args)}\n`) : cliError(1, "")).source.current()
    expect(await failureOf(expired(settings))).toEqual({ kind: "sign-in-expired", profile: "work", signIn: { profile: "root", command: ["aws", "sso", "login", "--profile", "root"] } })
    settings.set("configure get login_session --profile=root", "arn:aws:iam::1:user/x")
    expect(await failureOf(expired(settings))).toMatchObject({ signIn: { command: ["aws", "login", "--profile", "root"] } })
  })
})

describe("the cloud identity", () => {
  test("its certificates form one chain that only it can extend", () => {
    const { authority, key } = makeIdentityCertificates("flywheel-cloud-x", new Date("2026-01-01T00:00:00Z"))
    const root = new X509Certificate(authority)
    const own = new X509Certificate(Buffer.from(key.certificate, "base64"))
    expect(root.ca).toBe(true)
    expect(own.ca).toBe(false)
    expect(own.checkIssued(root)).toBe(true)
    expect(own.verify(root.publicKey)).toBe(true)
    expect(own.checkPrivateKey(createPrivateKey(Redacted.value(key.privateKey)))).toBe(true)
    expect(own.subject).toBe("CN=flywheel-cloud-x")
    expect(BigInt(`0x${own.serialNumber}`).toString()).toBe(key.serial)
    expect(own.validToDate.getUTCFullYear()).toBe(2035)
  })

  test("gives an hour of credentials, renews them before they expire, and tells a refusal from a network fault", async () => {
    let now = Date.parse("2026-01-01T00:00:00Z")
    let answer: () => Response = () => Response.json({ credentialSet: [{ credentials: { accessKeyId: "ASIA", secretAccessKey: "SESSION-SECRET", sessionToken: "t", expiration: new Date(now + 3_600_000).toISOString() } }] }, { status: 201 })
    const requests: RequestInit[] = []
    const place = { account: ACCOUNT, region: REGION }
    const identity = { ...makeIdentityCertificates("n"), trustAnchorArn: "anchor", profileArn: "profile", roleArn: "role" }
    const options = { place, signal, now: () => now, fetch: fakeFetch(async (_url, init) => { requests.push(init ?? {}); return answer() }) }
    const source = createCloudIdentityCredentials({ ...options, identity: () => identity })
    const first = await source.current()
    expect(new Headers(requests[0]?.headers).get("authorization")).toStartWith(`AWS4-X509-ECDSA-SHA256 Credential=${identity.key.serial}/20260101/${REGION}/rolesanywhere/aws4_request`)
    expect(JSON.stringify(requests)).not.toContain(Redacted.value(identity.key.privateKey).split("\n")[1] ?? "")
    expect(Bun.inspect(first)).not.toContain("SESSION-SECRET")
    now += 54 * 60_000
    expect(await source.current()).toBe(first)
    now += 2 * 60_000
    expect(await source.current()).not.toBe(first)

    now += 3_600_000
    answer = () => Response.json({ message: "Untrusted certificate." }, { status: 403 })
    expect(await failureOf(source.current())).toEqual({ kind: "identity-refused", ...place, detail: "Untrusted certificate." })
    answer = () => { throw new Error("reset") }
    expect(await failureOf(source.current())).toMatchObject({ kind: "unreachable" })
    expect(await failureOf(createCloudIdentityCredentials({ ...options, identity: () => undefined }).current())).toEqual({ kind: "identity-missing", ...place })
  })
})
