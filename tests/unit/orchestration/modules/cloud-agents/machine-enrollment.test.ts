import { afterEach, describe, expect, test } from "bun:test"
import { statSync } from "node:fs"
import { join } from "node:path"
import type { MachineSetupHost } from "../../../../../src/orchestration/module-contract/cli-contribution.js"
import { createCloudIdentityStore } from "../../../../../src/orchestration/modules/cloud-agents/aws/identity/identity-store.js"
import { createAwsClient } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import { createAccountObjects } from "../../../../../src/orchestration/modules/cloud-agents/account/account-setup.js"
import { machineInstallation } from "../../../../../src/orchestration/modules/cloud-agents/control/managed-installation.js"
import { removeAccountObjects } from "../../../../../src/orchestration/modules/cloud-agents/control/account-removal.js"
import { fakeFetch } from "../../../../helpers/fake-fetch.js"
import { enrollMachine } from "../../../../../src/orchestration/modules/cloud-agents/cli/machine-enrollment.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../../helpers/owned-command-fake.js"
import { buildRuns, cloudComputers, noun, PROJECT } from "./_cloud-computer.js"
import { ACCOUNT, REGION, PERSON_SECRET, SESSION_SECRET, signIn } from "./_fake-aws.js"

const { computer } = cloudComputers()
afterEach(() => { process.exitCode = 0 })

describe("managed machine enrollment", () => {
  test("only a fresh session for the managed destination enables a project and retry preserves its opt-out", async () => {
    const machine = { account: ACCOUNT, region: REGION, instance: "i-1234567890abcdef0" }
    const { service, aws, start, userDataRoot: root } = await computer({ managedMachine: async () => JSON.stringify(machine) })
    const identity = () => createCloudIdentityStore(root, "installed").read(machine)
    const certificate = await service.machineCertificate()
    expect(identity()).toBeUndefined()
    if (process.platform !== "win32") expect(statSync(join(root, "auth", "cloud-agents.json")).mode & 0o077).toBe(0)
    const prefix = `arn:aws:rolesanywhere:${REGION}:${ACCOUNT}:`
    const registration = { ...certificate, profile: "work", trustAnchorArn: prefix + "trust-anchor/a", profileArn: prefix + "profile/b" }
    for (const substitution of [
      { instance: "i-00000000000000000" }, { account: "999999999999" }, { region: "us-east-1" }, { authority: "other" },
      { profileArn: registration.profileArn.replace(REGION, "us-east-1") }, { trustAnchorArn: registration.trustAnchorArn.replace(ACCOUNT, "999999999999") },
    ]) await expect(service.registerMachine(PROJECT, { ...registration, ...substitution })).rejects.toThrow("does not match")
    expect(aws.calls).toEqual([])
    aws.sessions.refusals = Infinity
    await expect(service.registerMachine(PROJECT, registration)).rejects.toMatchObject({ failure: { kind: "identity-refused" } })
    expect(service.project(PROJECT)).toBeUndefined()
    expect(identity()).toBeUndefined()
    await service.dispose()
    const resumed = start().service
    aws.sessions.refusals = 0
    await resumed.registerMachine(PROJECT, registration)
    expect(identity()?.authority).toBe(certificate.authority)
    expect(resumed.project(PROJECT)).toMatchObject({ agents: "cloud-machines", environment_files: [] })
    await resumed.placeAgents(PROJECT, "this-computer")
    await resumed.allowEnvironmentFile(PROJECT, ".env", true)
    await resumed.registerMachine(PROJECT, registration)
    expect(resumed.project(PROJECT)).toMatchObject({ agents: "this-computer", environment_files: [".env"] })
    expect(aws.sessions.given).toBe(2)
  })

  test("managed enrollment uses only the local AWS profile, pins the installation and resumes the same build", async () => {
    const machine = { account: ACCOUNT, region: REGION, instance: "i-0123456789abcdef0" }
    const { account, aws, service, packed } = await computer({ managedMachine: async () => JSON.stringify(machine) })
    const target = noun(account)
    const traffic: string[] = []
    const host: MachineSetupHost = {
      shellQuoted: word => `'${word}'`, openUrl: async () => false,
      print: line => traffic.push(line), error: line => traffic.push(line),
      async start(command, terminal, stdin) {
        expect(stdin).toBeUndefined()
        traffic.push(command)
        const registration = /--machine-registration '(.*)'$/.exec(command)?.[1]
        const response = registration === undefined ? await target("setup", "--machine-certificate") : await target("setup", "--machine-registration", registration)
        traffic.push(response.text)
        for (const line of response.text.split("\n")) terminal.output(line)
        return { exited: Promise.resolve(response.exitCode), end: async () => {} }
      },
    }
    const cli = fakeOwnedCommandRunner(async () => ownedCommandResult(JSON.stringify({ AccessKeyId: "AKIA-INITIATOR", SecretAccessKey: PERSON_SECRET })))
    const project = { ...machine, root: PROJECT, profile: "work" }
    const enroll = (change: Partial<typeof project> = {}, request = aws.fetch) => enrollMachine(host, { ...project, ...change }, { run: cli.run, which: () => "aws", loginShellPath: () => undefined }, request)
    for (const substitution of [{ account: "999999999999" }, { region: "us-east-1" }, { instance: "i-00000000000000000" }]) {
      await expect(enroll(substitution)).rejects.toThrow("did not confirm")
    }
    expect(cli.calls).toHaveLength(0)
    const changed = fakeFetch(async input => {
      expect(String(input)).toContain("sts.")
      return new Response("<Account>999999999999</Account>")
    })
    await expect(enroll({}, changed)).rejects.toThrow("now reaches AWS account 999999999999")
    expect(service.project(PROJECT)).toBeUndefined()
    aws.denied.add("rolesanywhere:CreateProfile")
    await expect(enroll()).rejects.toThrow("rolesanywhere:CreateProfile")
    expect(aws.anchors).toHaveLength(0)
    expect(service.project(PROJECT)).toBeUndefined()
    aws.denied.clear()
    const signal = new AbortController().signal
    const client = (region: string) => createAwsClient({ region, credentials: signIn(), signal, fetch: aws.fetch })
    const existing = await createAccountObjects(client(REGION), { account: ACCOUNT, installation: "existing", identity: undefined })
    if (existing.kind !== "ready") return expect.unreachable()
    const first = enroll()
    const arn = await Promise.race([buildRuns(aws), first.then(() => { throw new Error("Enrollment ended before building") })])
    aws.endBuild(arn, "SUCCESSFUL")
    await first
    await enroll()
    expect(packed).toEqual([[]])
    expect(aws.anchors).toHaveLength(2)
    expect(aws.profiles).toHaveLength(2)
    expect(aws.calls.filter(call => call.action === "iam:CreateRole").at(-1)?.keyId).toBe("AKIA-INITIATOR")
    expect(aws.calls.find(call => call.action === "lambda:CreateMicrovmImage")?.keyId).toStartWith("ASIA")
    for (const { command } of cli.calls) expect(command).toContain("--profile=work")
    for (const secret of [PERSON_SECRET, SESSION_SECRET, "PRIVATE KEY", "AKIA-INITIATOR", "aws sso login"]) expect(traffic.join("\n")).not.toContain(secret)
    const anchor = aws.anchors.find(item => item.trustAnchorArn !== existing.identity.trustAnchorArn) ?? expect.unreachable()
    const role = aws.roles.get(anchor.name) ?? expect.unreachable()
    const trust = role.trust
    role.trust = "{}"
    await expect(enroll()).rejects.toThrow("can be taken by others")
    role.trust = trust
    anchor.source.sourceData.x509CertificateData = "another certificate"
    await expect(enroll()).rejects.toThrow("different certificate")
    expect(aws.calls.some(call => /UpdateTrustAnchor|UpdateAssumeRolePolicy/.test(call.action))).toBeFalse()
    const removed = await removeAccountObjects({ account: ACCOUNT, regions: [REGION], client, signal, installation: machineInstallation(machine.instance), known: [], sleep: async () => {} })
    expect(removed.images).toEqual([arn])
    expect(aws.anchors.map(item => item.trustAnchorArn)).toEqual([existing.identity.trustAnchorArn])
    expect(aws.profiles.map(item => item.profileArn)).toEqual([existing.identity.profileArn])
    expect(aws.roles.has(anchor.name)).toBeFalse()
  })
})
