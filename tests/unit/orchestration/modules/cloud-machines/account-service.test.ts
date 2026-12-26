import { afterEach, describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { Redacted } from "effect"
import { cloudMachinesConfigSection } from "../../../../../src/orchestration/modules/cloud-machines/config.js"
import { createCloudMachinesAccountService, type CloudMachinesAccountServiceOptions } from "../../../../../src/orchestration/modules/cloud-machines/account-service.js"
import { BUILD_ROLE, bucketName, IDENTITY_PREFIX, OWN_TAG, personPolicy } from "../../../../../src/orchestration/modules/cloud-machines/account/account-objects.js"
import { createAwsClient } from "../../../../../src/orchestration/modules/cloud-machines/aws/aws-client.js"
import { createCloudIdentityStore } from "../../../../../src/orchestration/modules/cloud-machines/identity/identity-store.js"
import { createMachineToken, getMachine, runMachine, sweepMachines, terminateMachine } from "../../../../../src/orchestration/modules/cloud-machines/machines.js"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { configSection } from "../../../../../src/orchestration/config/schema/config-section.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fakeFetch } from "../../../../helpers/fake-fetch.js"
import { ACCOUNT, fakeAws, PERSON_SECRET, REGION, SESSION_SECRET, signIn, type FakeAws } from "./_fake-aws.js"

const temporary = temporaryDirectories()
const running: { dispose(): Promise<void> }[] = []
afterEach(async () => { for (const each of running.splice(0).toReversed()) await each.dispose() })

const PROJECT = "/work/app"
const CHOICE = { profile: "work", region: REGION }
const REMOVAL = { ...CHOICE, confirmedAccount: ACCOUNT }
const BUCKET = bucketName(ACCOUNT, REGION)
const INPUTS = { setupScript: "a", dependencyFiles: "b", runtime: "1", commit: "c" }
const archive = { file: new Blob(["zip"]), inputs: INPUTS }

/** One computer with Flywheel, before AWS of one account. */
async function computer(aws: FakeAws = fakeAws(), options: Partial<CloudMachinesAccountServiceOptions> = {}) {
  const root = temporary("cloud-machines-")
  const config = await createRuntimeConfigOwner({ userDataRoot: root, watch: false })
  running.push(config)
  const open = () => {
    const service = createCloudMachinesAccountService({
      userDataRoot: root, lane: "installed", config, launcher: { spawnOwned: () => { throw new Error("no program starts") } },
      signIn: () => signIn(), fetch: aws.fetch, openBucket: aws.openBucket, sleep: async (_ms, signal) => { await Bun.sleep(0); signal.throwIfAborted() }, user: "me", ...options,
    })
    running.push(service)
    return service
  }
  const service = open()
  const setUp = (projectRoot = PROJECT) => service.setUp({ ...CHOICE, projectRoot, confirmedAccount: ACCOUNT })
  const identity = () => createCloudIdentityStore(root, "installed").read({ account: ACCOUNT, region: REGION })
  return { aws, root, config, open, service, setUp, identity }
}

/** Waits until the build of the project runs at AWS. */
async function buildStarted(aws: FakeAws, arn: string): Promise<void> {
  while (aws.images.get(arn)?.versions.at(-1)?.state !== "IN_PROGRESS") await Bun.sleep(0)
}
const arnOf = (service: { image(root: string): { readonly arn: string } | undefined }): string => service.image(PROJECT)?.arn ?? ""

describe("account setup", () => {
  test("a service without a set-up project calls nobody and knows no project", async () => {
    const { aws, service } = await computer()
    expect(service.project(PROJECT)).toBeUndefined()
    expect(service.image(PROJECT)).toBeUndefined()
    expect(aws.calls).toEqual([])
  })

  test("the plan shows the account, five objects, the role that AWS adds, and the price, and creates nothing", async () => {
    const { aws, service } = await computer()
    const plan = await service.plan(CHOICE)
    expect(plan).toMatchObject({ kind: "plan", account: ACCOUNT, objects: [
      { kind: "bucket", name: BUCKET, state: "absent" }, { kind: "role", name: BUILD_ROLE, state: "absent" },
      { kind: "trust-anchor", state: "absent" }, { kind: "role", state: "absent" }, { kind: "profile", state: "absent" },
      { kind: "service-linked-role", name: "AWSServiceRoleForRolesAnywhere", state: "absent" },
    ] })
    expect(plan.kind === "plan" && plan.usdPerMachineHour).toBeCloseTo(0.1261, 4)
    expect([aws.buckets.size, aws.roles.size, aws.anchors.length, aws.profiles.length]).toEqual([0, 0, 0, 0])
    aws.roles.set("AWSServiceRoleForRolesAnywhere", { tags: {}, trust: "", policies: new Map() })
    const later = await service.plan(CHOICE)
    expect(later.kind === "plan" && later.objects.at(-1)).toMatchObject({ kind: "service-linked-role", state: "ready" })
  })

  test("setup makes the objects, waits until the identity works, and records the choice outside the project", async () => {
    const { aws, service, setUp, config, root, identity } = await computer()
    aws.sessions.refusals = 3
    expect(await setUp()).toEqual({ kind: "ready" })
    expect(aws.sessions.given).toBe(1)
    expect(aws.buckets.get(BUCKET)?.access).toContain("<BlockPublicPolicy>true")
    expect(aws.buckets.get(BUCKET)?.expiry).toContain("<Days>1</Days>")
    expect(service.project(PROJECT)).toEqual({ ...CHOICE, account: ACCOUNT, agents: "cloud-machines" })
    expect(configSection(config.snapshot().config, cloudMachinesConfigSection).projects[PROJECT]?.profile).toBe("work")
    const trust = aws.roles.get(aws.anchors[0]?.name ?? "")?.trust ?? ""
    expect(trust).toContain(aws.anchors[0]?.trustAnchorArn ?? "no anchor")

    const key = Redacted.value(identity()?.key.privateKey ?? Redacted.make(""))
    const secretFile = join(root, "auth", "cloud-machines.json")
    if (process.platform !== "win32") expect(statSync(secretFile).mode & 0o077).toBe(0)
    const holders = readdirSync(root, { recursive: true, encoding: "utf8" }).map((path) => join(root, path)).filter((path) => statSync(path).isFile() && readFileSync(path, "utf8").includes(key.split("\n")[1] ?? "?"))
    expect(holders).toEqual([secretFile])
    expect(Bun.inspect(identity()) + JSON.stringify(identity()) + JSON.stringify(aws.calls)).not.toContain(key.split("\n")[1])

    // Other projects use the same objects and the same key.
    await Promise.all([setUp("/work/other"), setUp("/work/third")])
    expect([aws.anchors.length, aws.profiles.length, aws.roles.size]).toEqual([1, 1, 2])
    expect(Redacted.value(identity()?.key.privateKey ?? Redacted.make(""))).toBe(key)
    await service.placeAgents(PROJECT, "this-computer")
    await setUp()
    expect(service.project(PROJECT)?.agents).toBe("this-computer")
  })

  test("two first setups at the same time make one identity that works", async () => {
    const { aws, setUp, identity } = await computer()
    expect(await Promise.all([setUp(), setUp("/work/other")])).toEqual([{ kind: "ready" }, { kind: "ready" }])
    expect(aws.anchors.map(({ trustAnchorArn }) => trustAnchorArn)).toEqual([identity()?.trustAnchorArn ?? "none"])
    expect(aws.profiles).toHaveLength(1)
  })

  test("setup stops when the profile reaches another account than the confirmed one", async () => {
    const { aws, service } = await computer()
    expect(await service.setUp({ ...CHOICE, projectRoot: PROJECT, confirmedAccount: "000000000000" })).toEqual({ kind: "account-changed", account: ACCOUNT })
    expect(aws.roles.size).toBe(0)
  })

  // The right to make roles is the one that a person most often lacks, so its refusal comes before anything is made.
  test.each([
    ["iam:CreateRole", []],
    ["rolesanywhere:CreateProfile", ["iam:CreateRole", "rolesanywhere:CreateTrustAnchor", "iam:CreateRole"]],
    ["s3:CreateBucket", ["iam:CreateRole", "rolesanywhere:CreateTrustAnchor", "iam:CreateRole", "rolesanywhere:CreateProfile"]],
  ])("without %s it answers the policy and leaves nothing", async (permission, madeBefore) => {
    const { aws, service, setUp, identity } = await computer()
    aws.denied.add(permission)
    expect(await setUp()).toEqual({ kind: "rights-missing", permission, policy: personPolicy(ACCOUNT), leftBehind: [] })
    expect(aws.calls.map(({ action }) => action).filter((action) => action.includes(":Create"))).toEqual([...madeBefore, permission])
    expect([aws.buckets.size, aws.roles.size, aws.anchors.length, aws.profiles.length]).toEqual([0, 0, 0, 0])
    expect(service.project(PROJECT)).toBeUndefined()
    expect(identity()).toBeUndefined()
  })

  test("the answered policy lets a person set up and remove, and gives no other work to their sign-in", async () => {
    const allowed = new Set(personPolicy(ACCOUNT).Statement.flatMap(({ Action }) => Action))
    const { aws, service, setUp } = await computer()
    await setUp()
    await service.plan(CHOICE)
    const build = service.build(PROJECT, archive)
    await buildStarted(aws, arnOf(service))
    aws.endBuild(arnOf(service), "SUCCESSFUL")
    await build
    await service.remove(REMOVAL)
    const byPerson = [...new Set(aws.calls.filter(({ keyId }) => keyId === "AKIDPERSON").map(({ action }) => action))].filter((action) => action !== "sts:GetCallerIdentity")
    expect(byPerson.filter((action) => !allowed.has(action))).toEqual([])
    expect(byPerson.filter((action) => /CreateMicrovmImage|PutObject|RunMicrovm/.test(action))).toEqual([])
  })

  test("it refuses a foreign bucket, and own objects with other settings, before it makes anything", async () => {
    const { aws, setUp } = await computer()
    aws.buckets.set(BUCKET, { tags: {}, objects: new Set() })
    expect(await setUp()).toMatchObject({ kind: "refused", object: { kind: "bucket", name: BUCKET } })
    expect(aws.roles.size).toBe(0)
    aws.buckets.set(BUCKET, { tags: { [OWN_TAG.key]: OWN_TAG.value }, access: "<BlockPublicAcls>false</BlockPublicAcls>", objects: new Set() })
    expect(await setUp()).toMatchObject({ kind: "refused", reason: expect.stringContaining("public access") })
    aws.buckets.clear()
    aws.roles.set(BUILD_ROLE, { tags: { [OWN_TAG.key]: OWN_TAG.value }, trust: JSON.stringify({ Version: "2012-10-17", Statement: [] }), policies: new Map() })
    expect(await setUp()).toMatchObject({ kind: "refused", object: { kind: "role", name: BUILD_ROLE } })
    expect(aws.anchors).toEqual([])
  })

  test("it adopts its own bucket only while everything in it ends after a day", async () => {
    const { aws, service, setUp } = await computer()
    await setUp()
    const own = aws.buckets.get(BUCKET)
    if (!own) throw new Error("no bucket")
    const rule = (filter: string, uploads = "<AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload>") =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ID>expire</ID>${filter}<Status>Enabled</Status><Expiration><Days>1</Days></Expiration>${uploads}</Rule></LifecycleConfiguration>`
    const bucketState = async (change: { readonly expiry?: string; readonly versioning?: string }) => {
      aws.buckets.set(BUCKET, { ...own, ...change })
      const plan = await service.plan(CHOICE)
      return plan.kind === "plan" ? plan.objects[0]?.state : plan.kind === "refused" ? plan.object.name : plan.kind
    }
    expect(await bucketState({})).toBe("ready")
    // S3 can write an empty prefix in each of these forms.
    for (const all of ["<Filter><Prefix/></Filter>", "<Filter><Prefix></Prefix></Filter>", "<Filter/>", "<Filter></Filter>", "<Prefix/>"]) expect([all, await bucketState({ expiry: rule(all) })]).toEqual([all, "ready"])
    for (const some of [
      "<Filter><Tag><Key>a</Key><Value>b</Value></Tag></Filter>", "<Filter><Prefix>logs/</Prefix></Filter>", "<Prefix>logs/</Prefix>",
      "<Filter><ObjectSizeGreaterThan>9</ObjectSizeGreaterThan></Filter>", "<Filter><And><Prefix/><Tag><Key>a</Key><Value>b</Value></Tag></And></Filter>",
    ]) expect([some, await bucketState({ expiry: rule(some) })]).toEqual([some, BUCKET])
    expect(await bucketState({ expiry: rule("<Filter><Prefix/></Filter>", "") })).toBe(BUCKET)
    expect(await bucketState({ versioning: "Enabled" })).toBe(BUCKET)
    expect(await bucketState({ versioning: "Suspended" })).toBe(BUCKET)
  })

  test("a new setup repairs a removed trust anchor with a new key, and does not turn on one that was turned off", async () => {
    const { aws, setUp, identity } = await computer()
    await setUp()
    const key = Redacted.value(identity()?.key.privateKey ?? Redacted.make(""))
    const [anchor] = aws.anchors
    if (!anchor) throw new Error("no anchor")
    anchor.enabled = false
    expect(await setUp()).toMatchObject({ kind: "refused", object: { kind: "trust-anchor" } })
    aws.anchors.length = 0
    expect(await setUp()).toEqual({ kind: "ready" })
    expect(Redacted.value(identity()?.key.privateKey ?? Redacted.make(""))).not.toBe(key)
    expect(aws.roles.get(aws.anchors[0]?.name ?? "")?.trust).toContain(aws.anchors[0]?.trustAnchorArn ?? "no anchor")
    // An interrupted setup leaves an anchor whose key nobody holds.
    const [orphan] = aws.anchors
    if (orphan) orphan.source = { sourceData: { x509CertificateData: "lost" } }
    expect(await setUp()).toEqual({ kind: "ready" })
    expect(aws.anchors).toHaveLength(1)
    expect(aws.anchors[0]?.source.sourceData.x509CertificateData).toBe(identity()?.authority ?? "")
  })
})

describe("the project's image", () => {
  test("a build ends ready on the cloud identity, and a later failed one answers its log and keeps the active version", async () => {
    const { aws, service, setUp } = await computer()
    await setUp()
    expect(service.image(PROJECT)?.state).toBe("none")
    aws.calls.length = 0
    const first = service.build(PROJECT, archive)
    const arn = arnOf(service)
    await expect(service.build(PROJECT, archive)).rejects.toThrow("is running")
    await buildStarted(aws, arn)
    expect(service.image(PROJECT)?.state).toBe("building")
    expect(aws.buckets.get(BUCKET)?.objects.size).toBe(1)
    aws.endBuild(arn, "SUCCESSFUL")
    expect(await first).toMatchObject({ state: "ready", active: { version: "1.0", inputs: INPUTS } })
    expect(aws.buckets.get(BUCKET)?.objects.size).toBe(0)
    expect(aws.images.get(arn)?.name).toMatch(/^flywheel-installed-[0-9a-f]{32}$/)
    expect(aws.images.get(arn)?.tags[OWN_TAG.key]).toBe(OWN_TAG.value)
    expect(aws.calls.filter(({ keyId }) => keyId === "AKIDPERSON")).toEqual([])

    const second = service.build(PROJECT, { ...archive, inputs: { ...INPUTS, commit: "d" } })
    await buildStarted(aws, arn)
    aws.endBuild(arn, "FAILED", ["step 1", "missing-tool: not found"])
    expect(await second).toMatchObject({ state: "failed", active: { version: "1.0", inputs: INPUTS }, failure: { reason: "The container image build failed.", log: "step 1\nmissing-tool: not found" } })
    expect(aws.buckets.get(BUCKET)?.objects.size).toBe(0)
  })

  test("a restart follows the running build and starts no second one", async () => {
    const { aws, service, setUp, open } = await computer()
    await setUp()
    const cut = service.build(PROJECT, archive).catch((error: Error) => error.message)
    const arn = arnOf(service)
    await buildStarted(aws, arn)
    await service.dispose()
    expect(await cut).toBe("Flywheel is stopping.")
    const next = open()
    expect(next.image(PROJECT)?.state).toBe("building")
    aws.endBuild(arn, "SUCCESSFUL")
    expect(await next.followBuild(PROJECT)).toMatchObject({ state: "ready", active: { version: "1.0" } })
    expect(aws.images.get(arn)?.versions).toHaveLength(1)
    expect(aws.buckets.get(BUCKET)?.objects.size).toBe(0)
  })

  test("a build whose image is deleted at AWS fails, so that a new one can start", async () => {
    const { aws, service, setUp } = await computer()
    await setUp()
    const build = service.build(PROJECT, archive)
    await buildStarted(aws, arnOf(service))
    aws.images.clear()
    expect(await build).toMatchObject({ state: "failed", failure: { reason: "The image was deleted during its build." } })
  })

  test("a refused identity ends the build with its own reason, and an outage does not", async () => {
    const { aws, setUp, open, service } = await computer()
    await setUp()
    await service.dispose()
    aws.sessions.refusals = Number.POSITIVE_INFINITY
    const refused = open()
    await expect(refused.build(PROJECT, archive)).rejects.toMatchObject({ failure: { kind: "identity-refused" } })
    expect(refused.image(PROJECT)).toMatchObject({ state: "failed", failure: { reason: expect.stringContaining("Set up cloud machines again") } })
    aws.sessions.refusals = 0
    const build = refused.build(PROJECT, archive).catch(() => "cut")
    await buildStarted(aws, arnOf(refused))
    await refused.dispose()
    await build
    aws.sessions.unreachable = true
    const offline = open()
    const followed = offline.followBuild(PROJECT)
    // Longer than all attempts of one call.
    for (let turns = 0; turns < 40; turns += 1) await Bun.sleep(0)
    expect(offline.image(PROJECT)?.state).toBe("building")
    aws.endBuild(arnOf(offline), "SUCCESSFUL")
    aws.sessions.unreachable = false
    expect(await followed).toMatchObject({ state: "ready" })
  })

  test("a repaired setup continues to follow the build that a refused identity stopped", async () => {
    const { aws, setUp, open, service } = await computer()
    await setUp()
    const build = service.build(PROJECT, archive).catch(() => "cut")
    const arn = arnOf(service)
    await buildStarted(aws, arn)
    await service.dispose()
    await build
    aws.sessions.refusals = 1
    const next = open()
    await expect(next.followBuild(PROJECT)).rejects.toMatchObject({ failure: { kind: "identity-refused" } })
    expect(next.image(PROJECT)?.state).toBe("building")
    aws.endBuild(arn, "SUCCESSFUL")
    await next.setUp({ ...CHOICE, projectRoot: PROJECT, confirmedAccount: ACCOUNT })
    while (next.image(PROJECT)?.state === "building") await Bun.sleep(0)
    expect(next.image(PROJECT)?.state).toBe("ready")
  })
})

describe("machines", () => {
  test("the sweep ends only machines of the own image that no hold claims, and none while a hold is unnamed", async () => {
    const aws = fakeAws()
    const client = createAwsClient({ credentials: signIn(), region: REGION, signal: new AbortController().signal, fetch: aws.fetch })
    const run = (image: string, clientToken: string) => runMachine(client, { imageArn: aws.arnOf(image), imageVersion: "1.0", clientToken, maximumSeconds: 28_800, idle: { suspendAfterSeconds: 300, endAfterSeconds: 3_600 } })
    const [claimed, lost, foreign] = [await run("own", "1"), await run("own", "2"), await run("other", "3")]
    expect((await run("own", "1")).microvmId).toBe(claimed.microvmId)
    expect(JSON.parse(aws.calls[0]?.body ?? "")).toMatchObject({ clientToken: "1", idlePolicy: { maxIdleDurationSeconds: 300, suspendedDurationSeconds: 3_600, autoResumeEnabled: true } })
    expect(JSON.parse(aws.calls[0]?.body ?? "")).not.toHaveProperty("executionRoleArn")

    expect(await sweepMachines(client, aws.arnOf("own"), async () => [{ machineId: claimed.microvmId }, {}])).toEqual({ kind: "unresolved" })
    expect(await sweepMachines(client, aws.arnOf("own"), async () => [{ machineId: claimed.microvmId }])).toEqual({ kind: "swept", ended: [lost.microvmId] })
    expect(aws.machines.map(({ microvmId, state }) => [microvmId, state])).toEqual([[claimed.microvmId, "RUNNING"], [lost.microvmId, "TERMINATED"], [foreign.microvmId, "RUNNING"]])

    const token = await createMachineToken(client, claimed.microvmId, 30)
    expect([Redacted.value(token), String(token)]).toEqual(["machine-token", "<redacted>"])
    expect(await getMachine(client, "microvm-gone")).toBeUndefined()
    await terminateMachine(client, "microvm-gone")
  })
})

describe("removal", () => {
  async function withImage(computerOf: Awaited<ReturnType<typeof computer>>) {
    await computerOf.setUp()
    const build = computerOf.service.build(PROJECT, archive)
    await buildStarted(computerOf.aws, arnOf(computerOf.service))
    computerOf.aws.endBuild(arnOf(computerOf.service), "SUCCESSFUL", ["done"])
    await build
    return arnOf(computerOf.service)
  }

  test("a partial failure is named, a second run finishes it, and foreign objects stay", async () => {
    const own = await computer()
    const { aws, service, identity } = own
    const arn = await withImage(own)
    aws.machines.push({ microvmId: "m1", state: "RUNNING", imageArn: arn, imageVersion: "1.0", startedAt: 1, endpoint: "e" })
    aws.images.set(aws.arnOf("flywheel-of-somebody"), { name: "flywheel-of-somebody", state: "CREATED", tags: {}, versions: [] })
    aws.roles.set(`${IDENTITY_PREFIX}foreign`, { tags: {}, trust: "", policies: new Map() })
    aws.denied.add("lambda:DeleteMicrovmImage")
    const partial = await service.remove(REMOVAL)
    expect(partial).toMatchObject({ kind: "removed", images: [], regions: [] })
    if (partial.kind !== "removed") return
    expect(partial.remaining.map(({ object }) => object.split(" ")[0])).toEqual(["image", "cloud", "bucket", "role"])
    expect(aws.machines[0]?.state).toBe("TERMINATED")
    expect(service.project(PROJECT)).toBeDefined()

    aws.denied.clear()
    expect(await service.remove(REMOVAL)).toEqual({ kind: "removed", images: [arn], regions: [REGION], remaining: [] })
    expect([aws.buckets.size, aws.anchors.length, aws.profiles.length, aws.logs.size]).toEqual([0, 0, 0, 0])
    expect([...aws.roles.keys()]).toEqual([`${IDENTITY_PREFIX}foreign`])
    expect([...aws.images.keys()]).toEqual([aws.arnOf("flywheel-of-somebody")])
    expect(service.project(PROJECT)).toBeUndefined()
    expect(identity()).toBeUndefined()
    expect(await service.remove(REMOVAL)).toMatchObject({ remaining: [] })
  })

  test("another installation keeps its image, its identity, the bucket, and the build role, unless everyone's are removed", async () => {
    const mine = await computer()
    const theirs = await computer(mine.aws)
    const arn = await withImage(mine)
    await theirs.setUp()
    expect(await mine.service.remove(REMOVAL)).toMatchObject({ images: [arn], regions: [REGION], remaining: [{ object: `bucket ${BUCKET}` }, { object: `role ${BUILD_ROLE}` }] })
    expect(mine.aws.anchors.map(({ trustAnchorArn }) => trustAnchorArn)).toEqual([theirs.identity()?.trustAnchorArn ?? "none"])
    expect(mine.service.project(PROJECT)).toBeUndefined()
    const theirArn = await withImage(theirs)
    expect(await mine.service.remove({ ...REMOVAL, everyone: true })).toEqual({ kind: "removed", images: [theirArn], regions: [REGION], remaining: [] })
    expect([mine.aws.buckets.size, mine.aws.roles.size, mine.aws.anchors.length]).toEqual([0, 0, 0])
  })

  test("it deletes nothing when the profile reaches another account than the confirmed one", async () => {
    const own = await computer()
    const arn = await withImage(own)
    own.aws.calls.length = 0
    expect(await own.service.remove({ ...REMOVAL, confirmedAccount: "000000000000", everyone: true })).toEqual({ kind: "account-changed", account: ACCOUNT })
    expect(own.aws.calls.map(({ action }) => action)).toEqual(["sts:GetCallerIdentity"])
    expect(own.service.image(PROJECT)).toMatchObject({ state: "ready", arn })
  })

  test("a bucket of a person whose name only starts like ours stays and stops nothing", async () => {
    const { aws, service, setUp } = await computer()
    await setUp()
    const theirs = bucketName(ACCOUNT, "backup")
    aws.buckets.set(theirs, { tags: {}, objects: new Set(["mine"]) })
    expect(await service.remove(REMOVAL)).toEqual({ kind: "removed", images: [], regions: [REGION], remaining: [] })
    expect([...aws.buckets.keys()]).toEqual([theirs])
    expect(aws.roles.size).toBe(0)
  })

  test("it forgets an image that was gone from AWS before", async () => {
    const own = await computer()
    await withImage(own)
    own.aws.images.clear()
    await own.service.remove(REMOVAL)
    await own.setUp()
    expect(own.service.image(PROJECT)).toEqual({ state: "none", arn: arnOf(own.service) })
  })

  test("a build that is requested during a removal does not start", async () => {
    const aws = fakeAws()
    const listing = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const { service, setUp } = await computer(aws, { fetch: fakeFetch(async (input, init) => {
      if (String(input).includes("nameFilter=")) { listing.resolve(); await held.promise }
      return aws.fetch(input, init)
    }) })
    await setUp()
    const removal = service.remove(REMOVAL)
    await listing.promise
    const build = service.build(PROJECT, archive).catch((error: Error) => error.message)
    held.resolve()
    expect(await removal).toMatchObject({ remaining: [] })
    expect(await build).toContain("not set up")
    expect(aws.images.size).toBe(0)
  })

  test("it stops an upload that does not end, and the stopped build leaves no record", async () => {
    const uploading = Promise.withResolvers<void>()
    const { service, setUp } = await computer(fakeAws(), { openBucket: () => ({ file: () => ({ writer: () => ({ write: () => 1, flush: () => { uploading.resolve(); return new Promise<number>(() => {}) }, end: () => 1 }) }) }) })
    await setUp()
    const build = service.build(PROJECT, archive).catch((error: Error) => error.message)
    await uploading.promise
    expect(await service.remove(REMOVAL)).toMatchObject({ regions: [REGION], remaining: [] })
    expect(await build).toContain("removed")
    await setUp()
    expect(service.image(PROJECT)?.state).toBe("none")
  })

  test("a build that runs at AWS keeps its image, and is followed to its end after the removal", async () => {
    const { aws, service, setUp } = await computer()
    await setUp()
    const build = service.build(PROJECT, archive).catch((error: Error) => error.message)
    const arn = arnOf(service)
    await buildStarted(aws, arn)
    expect(await service.remove(REMOVAL)).toMatchObject({ images: [], regions: [], remaining: [{ reason: expect.stringContaining("being built") }, {}, {}, {}] })
    expect(await build).toContain("removed")
    expect(service.image(PROJECT)?.state).toBe("building")
    aws.endBuild(arn, "SUCCESSFUL")
    while (service.image(PROJECT)?.state === "building") await Bun.sleep(0)
    expect(service.image(PROJECT)).toMatchObject({ state: "ready", active: { version: "1.0" } })
  })
})

test("no secret is in a stored file but the key's own, whatever ran", async () => {
  const own = await computer()
  await own.setUp()
  own.aws.denied.add("s3:PutObject")
  const error = await own.service.build(PROJECT, archive).catch((reason: unknown) => reason)
  const text = Bun.inspect(error) + readdirSync(own.root, { recursive: true, encoding: "utf8" }).map((path) => join(own.root, path)).filter((path) => statSync(path).isFile()).map((path) => readFileSync(path, "utf8")).join("\n")
  expect(text).not.toContain(SESSION_SECRET)
  expect(text).not.toContain(PERSON_SECRET)
})
