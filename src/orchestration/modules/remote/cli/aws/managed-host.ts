import { Schema } from "effect"
import { createHash } from "node:crypto"
import { awsCommand, type HostOptions } from "./aws-command.js"
import { openAccess, whileIdle } from "./access.js"
import { cost, launch } from "./stack.js"

const sessionManager = "session-manager-plugin"
const tags = Schema.Array(Schema.Struct({ Key: Schema.String, Value: Schema.String }))
const stacks = Schema.Struct({ Stacks: Schema.Array(Schema.Struct({
  StackId: Schema.String, StackStatus: Schema.String, Tags: tags,
  Outputs: Schema.optionalKey(Schema.Array(Schema.Struct({ OutputKey: Schema.String, OutputValue: Schema.String }))),
})) })
const volumes = Schema.Struct({ Volumes: Schema.Array(Schema.Struct({ VolumeId: Schema.String, State: Schema.String, Tags: tags, Encrypted: Schema.Boolean })) })
const reservations = Schema.Struct({ Reservations: Schema.Array(Schema.Struct({ Instances: Schema.Array(Schema.Struct({
  InstanceId: Schema.String, State: Schema.Struct({ Name: Schema.String }),
  BlockDeviceMappings: Schema.Array(Schema.Struct({ DeviceName: Schema.String, Ebs: Schema.Struct({ VolumeId: Schema.String, DeleteOnTermination: Schema.Boolean }) })),
})) })) })

interface HostPlan {
  readonly account: string
  readonly home: string
  readonly summary: string
}

/** One host per installation, account and region. Show plan before consent
 *  for ensure/start. Removal requires the target from the unpriced preview
 *  for the same disk choice. All methods reject on ambiguous or failed AWS reads. */
export function managedHost(options: HostOptions) {
  const { region, installationId } = options
  if (!installationId.trim() || !options.profile.trim() || !/^[a-z]+-[a-z0-9-]+-\d+$/.test(region)) throw new Error("Specify an installation, AWS profile and region.")
  const aws = awsCommand(options)
  const owner = createHash("sha256").update(installationId).digest("hex")
  const name = `flywheel-remote-${owner.slice(0, 24)}`
  const scope = [{ Key: "FlywheelRemote", Value: owner }]
  const owned = (resource: { readonly Tags: typeof tags.Type }) => resource.Tags.some((tag) => tag.Key === "FlywheelRemote" && tag.Value === owner)
  const stackArgs = ["--stack-name", name]
  let destination = options.expectedAccount

  async function inspect() {
    const { Account: account } = await aws("sts", "get-caller-identity", [], Schema.Struct({ Account: Schema.String }))
    if (!/^\d{12}$/.test(account) || (destination !== undefined && destination !== account)) throw new Error("AWS account does not match the selected destination. Check the profile.")
    destination = account
    const { Stacks } = await aws("cloudformation", "describe-stacks", stackArgs, stacks)
    const stack = Stacks[0]
    const prefix = `arn:aws:cloudformation:${region}:${account}:stack/${name}/`
    if (Stacks.length > 1 || (stack && (!stack.StackId.startsWith(prefix) || !owned(stack)))) throw new Error(`Cannot verify ownership of ${name}. No changes made.`)
    const { Volumes } = await aws("ec2", "describe-volumes", ["--filters", `Name=tag:FlywheelStack,Values=${prefix}*`], volumes)
    const disk = Volumes[0]
    const source = disk?.Tags.find(({ Key }) => Key === "FlywheelStack")?.Value
    if (Volumes.length > 1 || (disk && (!owned(disk) || !disk.Encrypted || !source?.startsWith(prefix) || (stack && source !== stack.StackId)))) throw new Error(`Cannot identify one encrypted disk for ${name}. Check its EBS tags.`)
    const id = stack?.Outputs?.find(({ OutputKey }) => OutputKey === "Instance")?.OutputValue
    let state = stack?.StackStatus ?? "absent"
    if (stack?.StackStatus === "CREATE_COMPLETE") {
      if (!id || !/^i-[a-f0-9]+$/.test(id) || !disk) throw new Error(`Missing host or disk for ${name}. Check CloudFormation before retrying.`)
      const { Reservations } = await aws("ec2", "describe-instances", ["--instance-ids", id], reservations)
      const instance = Reservations[0]?.Instances[0]
      const root = instance?.BlockDeviceMappings.find(({ DeviceName }) => DeviceName === "/dev/xvda")
      if (instance?.InstanceId !== id || root?.Ebs.VolumeId !== disk.VolumeId || root.Ebs.DeleteOnTermination) throw new Error(`Cannot verify retained root disk on ${id}.`)
      state = instance.State.Name
    }
    const summary = `AWS account ${account}, ${region}: ${id ?? name} (${state}). ${disk ? `Disk ${disk.VolumeId} (${disk.State}).` : "No disk found."}`
    return { account, stack, disk, id, state, summary }
  }

  function removalTarget({ account, stack, id, disk }: Awaited<ReturnType<typeof inspect>>, deleteDisk: boolean) {
    return createHash("sha256").update(JSON.stringify([account, region, stack?.StackId, id, disk?.VolumeId, deleteDisk])).digest("hex").slice(0, 24)
  }

  async function running(create: boolean, canInstall = true) {
    let current = await inspect()
    if (!current.stack) {
      if (current.disk) throw new Error(`${current.summary} Recover the retained disk or explicitly remove it before creating another host.`)
      if (!create) throw new Error(`${current.summary} Run remote setup first.`)
      if (!canInstall) throw new Error("Use an installed Flywheel release to create a new machine. This build has no installer.")
      await launch(aws, name, scope)
    }
    if (!current.stack || current.state === "CREATE_IN_PROGRESS") {
      await aws("cloudformation", "wait", ["stack-create-complete", ...stackArgs])
      current = await inspect()
    }
    const { state, id } = current
    if (!id || !["running", "pending", "stopped"].includes(state)) throw new Error(`${current.summary} Check the stack and retry when stable.`)
    if (state === "stopped") await aws("ec2", "start-instances", ["--instance-ids", id])
    if (state !== "running") await aws("ec2", "wait", ["instance-running", "--instance-ids", id])
    return { id, account: current.account }
  }

  return {
    async plan(): Promise<HostPlan> {
      const { account, summary } = await inspect()
      return { account, home: "/home/ec2-user", summary: `${summary}\n${await cost(aws, region)}\nOne shared host, an outbound-only security group and a Systems Manager role. SSH needs ${sessionManager}.` }
    },
    async status() { return (await inspect()).summary },
    async ensure(canInstall = true) {
      // Do not start a billed machine when this computer cannot connect to it.
      const local = options.local ?? { platform: process.platform, which: Bun.which }
      if (local.platform === "win32") throw new Error("Setup over SSH needs macOS or Linux on this computer.")
      const missing = ["ssh", "ssh-keygen", "mkfifo", sessionManager].filter(tool => !local.which(tool))
      if (missing.length) throw new Error(`Install ${missing.join(", ")} on this computer and repeat setup.`)
      const { id, account } = await running(true, canInstall)
      return openAccess(aws, id, options, account)
    },
    async start() { return `${(await running(false)).id} is running.` },
    async stop() {
      const { id, state, summary } = await inspect()
      if (state === "stopped") return summary
      if (!id || (state !== "running" && state !== "stopping")) throw new Error(`${summary} Cannot stop this host.`)
      const stop = async () => {
        if (state === "running") await aws("ec2", "stop-instances", ["--instance-ids", id])
        await aws("ec2", "wait", ["instance-stopped", "--instance-ids", id])
      }
      if (state === "running") await whileIdle(options, id, stop)
      else await stop()
      return `${id} stopped. Disk retained.`
    },
    async removalPlan(deleteDisk: boolean) {
      const current = await inspect()
      const { account, summary, stack, disk } = current
      return { account, summary, target: stack || (deleteDisk && disk) ? removalTarget(current, deleteDisk) : undefined }
    },
    async remove(deleteDisk: boolean, targetId: string) {
      const current = await inspect()
      if (removalTarget(current, deleteDisk) !== targetId) throw new Error("The removal target changed. Preview removal again.")
      const { stack, id, state, disk, summary } = current
      if (stack) {
        const remove = async () => {
          const target = ["--stack-name", stack.StackId]
          if (state !== "DELETE_IN_PROGRESS") await aws("cloudformation", "delete-stack", target)
          await aws("cloudformation", "wait", ["stack-delete-complete", ...target])
        }
        if (state === "running" && id) await whileIdle(options, id, remove)
        else if (["stopped", "ROLLBACK_COMPLETE", "DELETE_IN_PROGRESS"].includes(state)) await remove()
        else throw new Error(`${summary} Cannot safely remove this host.`)
      }
      if (!disk) return "No managed host or disk remains."
      if (!deleteDisk) return `Disk ${disk.VolumeId} retained. Storage charges continue.`
      const args = ["--volume-ids", disk.VolumeId]
      await aws("ec2", "wait", ["volume-available", ...args])
      const after = await inspect()
      if (after.stack || after.disk?.VolumeId !== disk.VolumeId || after.disk.State !== "available") throw new Error(`Disk ownership or attachment changed. Did not delete ${disk.VolumeId}.`)
      await aws("ec2", "delete-volume", ["--volume-id", disk.VolumeId])
      await aws("ec2", "wait", ["volume-deleted", ...args])
      return `Host removed and disk ${disk.VolumeId} deleted.`
    },
  }
}
