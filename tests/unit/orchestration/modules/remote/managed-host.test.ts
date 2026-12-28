import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { runMachines } from "../../../../../src/orchestration/modules/remote/cli/machines.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { managedHost } from "../../../../../src/orchestration/modules/remote/cli/aws/managed-host.js"

const account = "123456789012"
const instance = "i-0123456789abcdef0"
const disk = "vol-0123456789abcdef0"
const owner = "b71ec76a185479c0d2c6365b0ba1943ab3d827a23c32f6c4d514a290a2f60241"
const stackId = `arn:aws:cloudformation:us-east-2:${account}:stack/flywheel-remote-b71ec76a185479c0d2c6365b/uuid`

function argument(words: readonly string[], name: string): string {
  const index = words.indexOf(name)
  if (index < 0) return expect.unreachable(`Missing ${name}`)
  return words[index + 1] ?? expect.unreachable(`Missing value for ${name}`)
}

async function removalTarget(host: ReturnType<typeof managedHost>, deleteDisk: boolean) {
  const plan = await host.removalPlan(deleteDisk)
  return plan.target ?? expect.unreachable("Missing removal target")
}

function fixture(state: "running" | "stopped" | "missing" = "missing", missingTool?: string) {
  const commands: string[][] = []
  const stack = { StackId: stackId, StackStatus: "CREATE_COMPLETE", Tags: [{ Key: "FlywheelRemote", Value: owner }], Outputs: [{ OutputKey: "Instance", OutputValue: instance }] }
  const volume = { VolumeId: disk, State: "in-use", Encrypted: true, Tags: [...stack.Tags, { Key: "FlywheelStack", Value: stackId }] }
  const replies = {
    "get-caller-identity": { Account: account },
    "describe-stacks": state === "missing" ? undefined : { Stacks: [stack] },
    "describe-volumes": { Volumes: state === "missing" ? [] : [volume] },
    "describe-instances": { Reservations: [{ Instances: [{ InstanceId: instance, State: { Name: state === "missing" ? "running" : state }, BlockDeviceMappings: [{ DeviceName: "/dev/xvda", Ebs: { VolumeId: disk, DeleteOnTermination: false } }] }] }] },
    "get-products": { PriceList: [JSON.stringify({ terms: { OnDemand: { sku: { priceDimensions: { usd: { pricePerUnit: { USD: "0.10" } } } } } } })] },
    "describe-subnets": { Subnets: [{ SubnetId: "subnet-12345678", VpcId: "vpc-12345678" }] },
    "create-stack": { StackId: "created" },
    "get-connection-status": { Status: "Connected" },
    "send-command": { Command: { CommandId: "12345678-1234-1234-1234-123456789012" } },
    "get-command-invocation": { Status: "Success", StandardOutputContent: "busy\n" },
    "delete-stack": {},
    "delete-volume": {},
    "start-instances": {},
    "stop-instances": {},
    wait: {},
  }
  const host = managedHost({
    local: { platform: "linux", which: tool => tool === missingTool ? null : `/bin/${tool}` },
    installationId: "local-installation", profile: "test", region: "us-east-2", expectedAccount: account,
    async run(words) {
      commands.push([...words])
      if (words[0] === "ssh-keygen") {
        writeFileSync(`${words.at(-1)}.pub`, "ssh-ed25519 AAAA flywheel-setup")
        return { stdout: "", stdoutBytes: new Uint8Array(), stderr: "", exitCode: 0, timedOut: false }
      }
      const op = words[2] ?? expect.unreachable("Missing AWS operation")
      if (op === "create-stack") {
        replies["describe-stacks"] = { Stacks: [stack] }
        replies["describe-volumes"] = { Volumes: [volume] }
      }
      const entry = Object.entries(replies).find(([operation]) => operation === op)
      if (!entry) throw new Error(`Unexpected operation ${op}`)
      const [, reply] = entry
      const missing = reply === undefined
      return { stdout: JSON.stringify(reply) ?? "", stdoutBytes: new Uint8Array(), timedOut: false, exitCode: missing ? 1 : 0,
        stderr: missing ? "An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id test does not exist" : "" }
    },
  })
  return { host, replies, commands, stack, volume }
}

test("planning names the destination and both charges before an idempotent, private launch", async () => {
  const { host, commands, replies } = fixture()
  const plan = await host.plan()
  expect(plan.account).toBe(account)
  expect(plan.summary).toContain("us-east-2")
  expect(plan.summary).toContain("$0.10")
  expect(plan.summary).toContain("$6.40/month")
  const queries = commands.filter(words => words.includes("get-products")).map(words => JSON.parse(argument(words, "--filters")))
  expect(queries).toContainEqual(expect.arrayContaining([
    { Field: "volumeApiName", Value: "gp3", Type: "TERM_MATCH" },
    { Field: "ebsAzConfiguration", Value: "single-az", Type: "TERM_MATCH" },
  ]))
  expect(commands.some((args) => args.includes("create-stack"))).toBeFalse()
  replies["get-command-invocation"] = { Status: "Success", StandardOutputContent: "ssh-ed25519 AAAA server\n" }
  const access = await host.ensure()
  await access.cleanup()
  expect(await host.start()).toContain(instance)
  expect(commands.filter((args) => args.includes("create-stack"))).toHaveLength(1)
  const create = commands.find((args) => args.includes("create-stack")) ?? expect.unreachable("Missing stack creation")
  const template = JSON.parse(argument(create, "--template-body"))
  const resources = Object.values<{ Type: string; Properties: { [name: string]: unknown } }>(template.Resources)
  const launch = resources.find(({ Type }) => Type === "AWS::EC2::LaunchTemplate")
  expect(launch?.Properties.LaunchTemplateData).toMatchObject({
    MetadataOptions: { HttpTokens: "required" },
    BlockDeviceMappings: [{ Ebs: { Encrypted: true, DeleteOnTermination: false } }],
  })
  expect(resources.find(({ Type }) => Type === "AWS::EC2::SecurityGroup")?.Properties.SecurityGroupIngress ?? []).toEqual([])
  expect(JSON.stringify(resources)).not.toContain("AdministratorAccess")
})

test("a build without an installer can rejoin but never create a host", async () => {
  const { host, commands } = fixture()
  await expect(host.ensure(false)).rejects.toThrow("release")
  expect(commands.some(words => words.includes("create-stack"))).toBeFalse()
})

test("a missing Session Manager plugin prevents a paid launch without blocking inspection", async () => {
  const { host, commands } = fixture("missing", "session-manager-plugin")
  expect(await host.status()).toContain(account)
  await expect(host.ensure()).rejects.toThrow("session-manager-plugin")
  expect(commands.some(words => words.includes("create-stack"))).toBeFalse()
})

test("a changed caller account prevents even an attempted start", async () => {
  const { host, replies, commands } = fixture("stopped")
  replies["get-caller-identity"] = { Account: "999999999999" }
  await expect(host.start()).rejects.toThrow("account")
  expect(commands).toHaveLength(1)
})

test("rejoin pins the returned key, removes local access and never launches another host", async () => {
  const { host, commands, replies } = fixture("running")
  replies["get-connection-status"] = { Status: "connected" }
  replies["get-command-invocation"] = { Status: "Success", StandardOutputContent: "ssh-ed25519 AAAA server\n" }
  const access = await host.ensure(false)
  const known = access.ssh.words.find((word) => word.startsWith("UserKnownHostsFile="))?.split('"')[1] ?? expect.unreachable("Missing host key file")
  try {
    expect(readFileSync(known, "utf8")).toBe(`${instance} ssh-ed25519 AAAA\n`)
    expect(access.ssh.words).toContain("StrictHostKeyChecking=yes")
    expect(access.ssh.words.at(-1)).toBe(`ec2-user@${instance}`)
    expect(commands.some((args) => args.includes("create-stack"))).toBeFalse()
  } finally {
    await access.cleanup()
  }
  expect(existsSync(known)).toBeFalse()
})

test("active work prevents stop and removal, but an idle host stops and starts with the same disk", async () => {
  const { host, commands, replies } = fixture("running")
  await expect(host.stop()).rejects.toThrow("active work")
  await expect(host.remove(true, await removalTarget(host, true))).rejects.toThrow("active work")
  expect(commands.some((args) => ["stop-instances", "delete-stack", "delete-volume"].includes(args[2] ?? ""))).toBeFalse()
  replies["get-command-invocation"] = { Status: "Success", StandardOutputContent: "unavailable\n" }
  await expect(host.stop()).rejects.toThrow("activity check")
  replies["get-command-invocation"] = { Status: "Success", StandardOutputContent: "idle\n" }
  expect(await host.stop()).toContain("retained")
  expect(commands.find((args) => args.includes("stop-instances"))).toContain(instance)
  const stopped = fixture("stopped")
  expect(await stopped.host.start()).toContain(instance)
  expect(stopped.commands.find((args) => args.includes("start-instances"))).toContain(instance)
})

test("retained disk blocks a fresh launch and needs separate confirmation even after stack removal", async () => {
  const { host, commands, replies, volume } = fixture("stopped")
  expect(await host.remove(false, await removalTarget(host, false))).toContain(disk)
  replies["describe-stacks"] = undefined
  volume.State = "available"
  await expect(host.ensure()).rejects.toThrow("retained disk")
  expect(commands.some((args) => args.includes("delete-volume") || args.includes("create-stack"))).toBeFalse()
  expect(await host.remove(true, await removalTarget(host, true))).toContain("deleted")
  expect(commands.find((args) => args.includes("delete-volume"))).toContain(disk)
})

test("removal previews without pricing, skips empty targets and refuses a replacement after confirmation", async () => {
  const previous = process.exitCode ?? 0
  try {
    const args = ["remove", "--aws", "--region", "us-east-2", "--delete-disk"]
    for (const state of ["missing", "stopped"] as const) {
      const { host, commands, replies, volume, stack } = fixture(state)
      replies["get-products"] = { PriceList: [] }
      const errors: string[] = []
      let prompts = 0
      await runMachines(args, testDirectories("/scratch"), {
        aws: () => host, log() {}, error: line => { errors.push(line) },
        async prompt() {
          prompts++
          stack.StackId += "-replacement"
          volume.Tags = [...stack.Tags, { Key: "FlywheelStack", Value: stack.StackId }]
          volume.VolumeId = "vol-1234"
          replies["describe-instances"] = { Reservations: [{ Instances: [{ InstanceId: instance, State: { Name: "stopped" }, BlockDeviceMappings: [{ DeviceName: "/dev/xvda", Ebs: { VolumeId: volume.VolumeId, DeleteOnTermination: false } }] }] }] }
          return account
        },
      })
      expect(commands.some(words => ["get-products", "delete-stack", "delete-volume"].includes(words[2] ?? ""))).toBeFalse()
      expect(prompts).toBe(state === "missing" ? 0 : 1)
      expect(errors).toEqual(state === "missing" ? [] : [expect.stringContaining("changed")])
    }
  } finally {
    process.exitCode = previous
  }
})

test("refuse a stack owned by another installation before changing it", async () => {
  const { host, commands, stack } = fixture("stopped")
  stack.Tags = []
  await expect(host.removalPlan(true)).rejects.toThrow("ownership")
  expect(commands.some((args) => args.includes("delete-stack"))).toBeFalse()
})

test("a retained disk without the installation tag is never deleted", async () => {
  const { host, commands, replies, volume } = fixture("stopped")
  replies["describe-stacks"] = undefined
  volume.State = "available"
  volume.Tags = volume.Tags.filter(({ Key }) => Key !== "FlywheelRemote")
  await expect(host.removalPlan(true)).rejects.toThrow("disk")
  expect(commands.some((args) => args.includes("delete-volume"))).toBeFalse()
})
