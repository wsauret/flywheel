import { Redacted, Schema } from "effect"
import type { AwsClient } from "./aws/aws-client.js"
import { AwsError, unlessAbsent } from "./aws/aws-error.js"

/** The port on which a machine answers the provider's hooks and the project's computer. */
export const MACHINE_PORT = 7_000

const MachineSchema = Schema.Struct({
  microvmId: Schema.String,
  /** AWS's own states: PENDING, RUNNING, SUSPENDING, SUSPENDED, TERMINATING, TERMINATED. */
  state: Schema.String,
  stateReason: Schema.optionalKey(Schema.String),
  imageArn: Schema.String,
  imageVersion: Schema.String,
  /** Unix seconds. */
  startedAt: Schema.Number,
})
export type Machine = typeof MachineSchema.Type
const RunningMachineSchema = Schema.Struct({ ...MachineSchema.fields, endpoint: Schema.String })
export type RunningMachine = typeof RunningMachineSchema.Type
const MachinePageSchema = Schema.Struct({ items: Schema.Array(MachineSchema), nextToken: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const TokenSchema = Schema.Struct({ authToken: Schema.Record(Schema.String, Schema.String) })
const NothingSchema = Schema.Struct({})

/** Whether AWS says that the machine ended or is ending, which only AWS can say (ARCH-RUNTIME-099). */
export const hasEnded = (machine: Pick<Machine, "state">): boolean => machine.state === "TERMINATED" || machine.state === "TERMINATING"

export interface MachineRequest {
  readonly imageArn: string
  readonly imageVersion: string
  /** Names the request. The same token answers the same machine again, also after its end, so a caller records it first. */
  readonly clientToken: string
  readonly maximumSeconds: number
  readonly idle: { readonly suspendAfterSeconds: number; readonly endAfterSeconds: number }
  /** Given to the machine's run hook. AWS refuses more than 16,384 bytes. */
  readonly payload?: string
}

/** Requests one machine. It gets no role, so it holds no AWS credential (PI-CLOUD-023). */
export function runMachine(aws: AwsClient, request: MachineRequest): Promise<RunningMachine> {
  return aws.lambda("RunMicrovm", "POST", ["microvms"], RunningMachineSchema, { body: {
    imageIdentifier: request.imageArn,
    imageVersion: request.imageVersion,
    clientToken: request.clientToken,
    maximumDurationInSeconds: request.maximumSeconds,
    idlePolicy: { maxIdleDurationSeconds: request.idle.suspendAfterSeconds, suspendedDurationSeconds: request.idle.endAfterSeconds, autoResumeEnabled: true },
    // An agent's commands write to it, and AWS would keep it after the machine ends.
    logging: { disabled: {} },
    ...(request.payload === undefined ? {} : { runHookPayload: request.payload }),
  } })
}

/** Undefined when AWS no longer knows the machine. */
export function getMachine(aws: AwsClient, machineId: string): Promise<RunningMachine | undefined> {
  return unlessAbsent(() => aws.lambda("GetMicrovm", "GET", ["microvms", machineId], RunningMachineSchema), "ResourceNotFoundException")
}

/** The machines of one image. AWS also lists machines that ended some time ago. */
export async function listMachines(aws: AwsClient, imageArn: string): Promise<readonly Machine[]> {
  const machines: Machine[] = []
  for (let next: string | null | undefined; ;) {
    const page: typeof MachinePageSchema.Type = await aws.lambda("ListMicrovms", "GET", ["microvms"], MachinePageSchema, { query: { imageIdentifier: imageArn, maxResults: "50", ...(next ? { nextToken: next } : {}) } })
    machines.push(...page.items)
    if (!page.nextToken) return machines
    next = page.nextToken
  }
}

/** A token that opens the machine's port for `minutes`, at most 60. It is sent in the header `x-aws-proxy-auth`. */
export async function createMachineToken(aws: AwsClient, machineId: string, minutes: number): Promise<Redacted.Redacted<string>> {
  const { authToken } = await aws.lambda("CreateMicrovmAuthToken", "POST", ["microvms", machineId, "auth-token"], TokenSchema, { body: { expirationInMinutes: minutes, allowedPorts: [{ port: MACHINE_PORT }] } })
  const token = authToken["X-aws-proxy-auth"]
  if (token === undefined) throw new AwsError({ kind: "service-fault", permission: "lambda:CreateMicrovmAuthToken", detail: "The answer holds no token." })
  return Redacted.make(token)
}

/** Asks AWS to end the machine. One that ended already is no failure. */
export async function terminateMachine(aws: AwsClient, machineId: string): Promise<void> {
  await unlessAbsent(() => aws.lambda("TerminateMicrovm", "DELETE", ["microvms", machineId], NothingSchema), "ResourceNotFoundException")
}

/** One hold of a machine. `machineId` is absent while the answer to its request is not recorded. */
export interface MachineClaim { readonly machineId?: string }

/** Ends each machine of the project's own image that no hold claims, and answers their ids (ARCH-RUNTIME-102).
 *
 *  It reads the claims after it lists the machines: a hold is written before its request, so each listed machine that
 *  somebody uses has its hold by then. While a hold does not name its machine, any unclaimed machine can be that one,
 *  so then it ends nothing and answers `unresolved`. The caller repeats that request, which names the machine. */
export async function sweepMachines(aws: AwsClient, imageArn: string, readClaims: () => Promise<readonly MachineClaim[]>): Promise<{ readonly kind: "swept"; readonly ended: readonly string[] } | { readonly kind: "unresolved" }> {
  const live = (await listMachines(aws, imageArn)).filter((machine) => !hasEnded(machine))
  if (live.length === 0) return { kind: "swept", ended: [] }
  const claims = await readClaims()
  const claimed = new Set(claims.map(({ machineId }) => machineId))
  const unclaimed = live.filter(({ microvmId }) => !claimed.has(microvmId)).map(({ microvmId }) => microvmId)
  if (unclaimed.length > 0 && claimed.has(undefined)) return { kind: "unresolved" }
  await Promise.all(unclaimed.map((machineId) => terminateMachine(aws, machineId)))
  return { kind: "swept", ended: unclaimed }
}
