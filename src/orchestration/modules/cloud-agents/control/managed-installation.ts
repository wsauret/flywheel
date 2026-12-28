import { lstat, readFile } from "node:fs/promises"
import { Option, Schema } from "effect"
import { errnoCode } from "../../../../infra/platform/files/system-error.js"
import { MachineDestinationSchema, type MachineRegistration } from "../../../../protocol/modules/cloud-agents/account-requests.js"
import { REGION_NAME } from "../aws/aws-client.js"
import type { CloudIdentity, CloudIdentityStore } from "../aws/identity/identity-store.js"
import type { ImageStore } from "../image/image-store.js"
import { identityName, roleArn } from "../account/account-objects.js"

const markerPath = "/etc/flywheel/managed-host"

export async function managedHost(): Promise<boolean> {
  if (process.platform !== "linux") return false
  try {
    const marker = await lstat(markerPath)
    return marker.isFile() && marker.uid === 0 && (marker.mode & 0o022) === 0
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false
    throw error
  }
}

async function readMarker(): Promise<string> {
  if (!await managedHost()) throw new Error("This computer is not a managed machine.")
  return readFile(markerPath, "utf8")
}

/** The SSH installer always runs the installed lane. An instance names only its own installation. */
export const machineInstallation = (instance: string): string => `ec2-installed-${instance}`

const decodeMachine = Schema.decodeUnknownOption(Schema.fromJsonString(MachineDestinationSchema), { onExcessProperty: "error" })

/** Only the root-owned SSM marker selects the destination, never a command argument. */
export async function prepareMachine(store: ImageStore, identities: CloudIdentityStore, read = readMarker) {
  const decoded = decodeMachine(await read())
  if (Option.isNone(decoded) || !REGION_NAME.test(decoded.value.region)) throw new Error("Run remote machine setup again to identify this host.")
  const machine = decoded.value
  const installation = machineInstallation(machine.instance)
  if (await store.identify(installation) !== installation) throw new Error("This machine already has a different cloud installation.")
  const name = identityName(installation, machine.region)
  const role = roleArn(machine.account, name)
  const { authority, key } = await identities.prepare(machine, role, name)
  return { machine, authority, key, role }
}

/** Reject a stale or substituted response before sending any proof of the private key. */
export function acceptRegistration({ machine, authority, key, role }: Awaited<ReturnType<typeof prepareMachine>>, registration: MachineRegistration): CloudIdentity {
  const { account, region, instance } = machine
  const { trustAnchorArn, profileArn } = registration
  const belongs = (arn: string, kind: string) => {
    const prefix = `arn:aws:rolesanywhere:${region}:${account}:${kind}/`
    return arn.startsWith(prefix) && /^[a-zA-Z0-9-]+$/.test(arn.slice(prefix.length))
  }
  if (registration.instance !== instance || registration.account !== account || registration.region !== region || registration.authority !== authority ||
      !belongs(trustAnchorArn, "trust-anchor") || !belongs(profileArn, "profile")) {
    throw new Error("The registration does not match this machine and AWS destination.")
  }
  return { authority, key, roleArn: role, trustAnchorArn, profileArn }
}
