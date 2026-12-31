import { Deferred, Effect, Schema, Stream } from "effect"
import { Socket } from "effect/socket"

import { isProjectColorSlot } from "../../../infra/projects/project-color.js"
import { AddProjectResultSchema, WebProjectOfferSchema } from "../../runtime/project-offers.js"
import type { ForgetProjectOutcome } from "../../runtime/account-attach.js"
import { RelayRefusal, attachDeviceChannel, type DeviceIdentity } from "./relay-channel.js"
import { decodeJsonFrame, fromBase64Url, RELAY_PROJECT_START_TIMEOUT_MS, type Placement } from "./relay-protocol.js"
import { sealedSocket } from "./sealed-socket.js"

/** Creating a project on a paired machine from a repository (PI-REMOTE-021).
 *
 *  A machine's account service announces one placement of its own beside its
 *  projects: the machine placement, whose id is the machine's runtime id. A
 *  device attaches to it like to a project and gets a sealed channel to the
 *  account service itself, which carries one exchange: the device names a
 *  repository, and the machine answers when it has cloned it, then when it has
 *  opened it, or why it could not. The relay sees one more placement and
 *  ciphertext, so the relay contract does not change. The same channel also
 *  resolves legacy placement ids and carries project release, status,
 *  cancellation and explicit open requests (PI-REMOTE-054), project colors, removal
 *  and the web account feed, and offers to open a released project in the
 *  other lane (PI-REMOTE-055).
 *
 *  The device never names a path on the machine. It names a repository
 *  (`repository-reference.ts`), and the machine derives the folder from the
 *  repository's name.
 *
 *  Bun-free and DOM-free apart from `WebSocket` and WebCrypto, which every
 *  host has. */

/** The machine placement's id: the machine's runtime id. A project placement
 *  is a keyed digest of a project root, so the two never meet. */
export function machinePlacementId(runtimeId: string): string {
  return runtimeId
}

export function isMachinePlacement(runtimeId: string, placement: Pick<Placement, "id">): boolean {
  return placement.id === machinePlacementId(runtimeId)
}

const ProjectCreateRequestSchema = Schema.Struct({ type: Schema.Literal("project.create"), repository: Schema.NonEmptyString })
/** Asks which project a placement id that releases before 2026-11-25 gave
 *  out names. Those releases announced the unkeyed SHA-256 of the project
 *  root, and a device that selected a project then still holds that id.
 *  Devices still send this request. When `convertSelection` stops sending
 *  it, mark this schema and the machine handler with the last sender release. */
const PlacementResolveRequestSchema = Schema.Struct({ type: Schema.Literal("placement.resolve"), placementId: Schema.NonEmptyString })
const ProjectControlSchema = Schema.Struct({
  type: Schema.Literal("project.control"),
  placementId: Schema.NonEmptyString,
  action: Schema.Literals(["request", "cancel", "status", "open", "stopTracking"]),
  removal: Schema.optionalKey(Schema.Literals(["discover", "confirm"])),
})
export type ProjectAction = typeof ProjectControlSchema.Type["action"]
const Ticket = Schema.String.check(Schema.isUUID())
const TransferSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("project.releases") }),
  Schema.Struct({ type: Schema.Literal("project.offer"), placementId: Schema.NonEmptyString }),
  Schema.Struct({ type: Schema.Literal("project.consume"), ticket: Ticket }),
])
export type ProjectTransfer = typeof TransferSchema.Type
/** The device's one request on the machine placement's channel. */
const MachineRequestSchema = Schema.Union([
  ProjectCreateRequestSchema, PlacementResolveRequestSchema, ProjectControlSchema, TransferSchema,
  Schema.Struct({ type: Schema.Literal("project.forget"), placementId: Schema.NonEmptyString }),
  Schema.Struct({ type: Schema.Literal("project.color"), placementId: Schema.NonEmptyString, slot: Schema.Number.check(Schema.makeFilter(isProjectColorSlot)) }),
  Schema.Struct({ type: Schema.Literal("account.feed") }),
  Schema.Struct({ type: Schema.Literal("project.offers") }),
  Schema.Struct({ type: Schema.Literal("project.add"), id: Ticket }),
])
export type MachineRequest = typeof MachineRequestSchema.Type

/** The machine's answers, in order: `project.opening` once the clone is
 *  recorded, `project.created` once the project is open, or `project.failed`
 *  at either step. A project that cloned but did not open stays on the
 *  machine's list as an asleep project. */
const ProjectOpeningSchema = Schema.Struct({ type: Schema.Literal("project.opening"), placementId: Schema.NonEmptyString, projectLabel: Schema.NonEmptyString })
const ProjectCreatedSchema = Schema.Struct({ type: Schema.Literal("project.created"), placementId: Schema.NonEmptyString, projectLabel: Schema.NonEmptyString })
const ProjectFailedSchema = Schema.Struct({ type: Schema.Literal("project.failed"), message: Schema.NonEmptyString })
const ProjectCreationAnswerSchema = Schema.Union([ProjectOpeningSchema, ProjectCreatedSchema, ProjectFailedSchema])
/** The machine's answer to `placement.resolve`: the project's current
 *  placement id, or none when no recorded project has the earlier one. */
const PlacementResolvedSchema = Schema.Struct({ type: Schema.Literal("placement.resolved"), placementId: Schema.optionalKey(Schema.NonEmptyString) })
const ProjectStateSchema = Schema.Struct({ type: Schema.Literal("project.state"), state: Schema.Literals(["waiting", "released", "open", "closed", "removing", "untracked"]) })
const ProjectControlFailedSchema = Schema.Struct({ ...ProjectFailedSchema.fields, reason: Schema.optionalKey(Schema.Literals(["held", "removing"])) })
const ProjectControlAnswerSchema = Schema.Union([ProjectStateSchema, ProjectControlFailedSchema])
export type ProjectState = typeof ProjectStateSchema.Type["state"]
const ProjectForgotSchema = Schema.Struct({ type: Schema.Literal("project.forgot"), outcome: Schema.Literals(["removed", "unknown", "in-use"]) })
const DestinationSchema = Schema.Struct({ runtimeId: Schema.NonEmptyString, lane: Schema.Literals(["dev", "installed"]) })
const Placements = Schema.Array(Schema.NonEmptyString)
const ReleasedProjectsSchema = Schema.Struct({
  released: Placements,
  destination: Schema.optionalKey(Schema.Struct({ ...DestinationSchema.fields, eligible: Placements })),
})
const ProjectOfferSchema = Schema.Struct({ ...DestinationSchema.fields, ticket: Ticket })
export type ReleasedProjects = typeof ReleasedProjectsSchema.Type
export type ProjectOffer = typeof ProjectOfferSchema.Type
const DiscoveryAnswer = Schema.Struct({ type: Schema.Literal("project.released"), projects: ReleasedProjectsSchema })
const OfferAnswer = Schema.Struct({ type: Schema.Literal("project.offered"), offer: ProjectOfferSchema })
const ConsumeAnswer = Schema.Struct({ type: Schema.Literal("project.opened"), placementId: Schema.NonEmptyString })
type TransferSuccess = typeof DiscoveryAnswer.Type | typeof OfferAnswer.Type | typeof ConsumeAnswer.Type
const ProjectColoredSchema = Schema.Struct({ type: Schema.Literal("project.colored") })
const ProjectOffersSchema = Schema.Array(WebProjectOfferSchema)
export type MachineAnswer = TransferSuccess | typeof ProjectColoredSchema.Type | typeof ProjectForgotSchema.Type | typeof ProjectControlAnswerSchema.Type | typeof ProjectCreationAnswerSchema.Type | typeof PlacementResolvedSchema.Type

const decodeOptions = { onExcessProperty: "error" } as const
export const decodeMachineRequest = Schema.decodeUnknownSync(MachineRequestSchema, decodeOptions)
const decodeOffers = Schema.decodeUnknownSync(ProjectOffersSchema, decodeOptions)
const decodeAdded = Schema.decodeUnknownSync(AddProjectResultSchema, decodeOptions)
const decodeProjectForgot = Schema.decodeUnknownSync(Schema.Union([ProjectForgotSchema, ProjectFailedSchema]), decodeOptions)
const decodeDiscovery = Schema.decodeUnknownSync(Schema.Union([DiscoveryAnswer, ProjectControlFailedSchema]), decodeOptions)
const decodeOffer = Schema.decodeUnknownSync(Schema.Union([OfferAnswer, ProjectControlFailedSchema]), decodeOptions)
const decodeConsume = Schema.decodeUnknownSync(Schema.Union([ConsumeAnswer, ProjectControlFailedSchema]), decodeOptions)
const decodeProjectColored = Schema.decodeUnknownSync(Schema.Union([ProjectColoredSchema, ProjectFailedSchema]), decodeOptions)
const decodeProjectState = Schema.decodeUnknownSync(ProjectControlAnswerSchema, decodeOptions)
const decodeProjectCreationAnswer = Schema.decodeUnknownSync(ProjectCreationAnswerSchema, decodeOptions)
const decodePlacementResolved = Schema.decodeUnknownSync(PlacementResolvedSchema, decodeOptions)

/** A project the machine created: its placement and the name it shows. */
export interface CreatedProject {
  readonly placementId: string
  readonly projectLabel: string
}

/** A paired machine's machine placement, as this device reaches it. */
interface MachineChannelAddress {
  readonly relay: string
  readonly runtimeId: string
  /** The machine's key as pairing recorded it; the channel is sealed to it. */
  readonly runtimePublicKey: string
  readonly device: DeviceIdentity
  /** The relay refused this pairing: the machine unpaired this device. The
   *  request then rejects with the same refusal. */
  readonly onUnpaired?: (refusal: RelayRefusal) => void
}

export interface ProjectCreationRequest extends MachineChannelAddress {
  readonly repository: string
  /** The machine cloned the repository and is opening the project. */
  readonly onOpening: (project: CreatedProject) => void
}

/** Asks a paired machine to create a project from a repository, and resolves
 *  once the machine has opened it. Rejects with a message a person can act
 *  on: the machine's own reason, or that the channel ended first. */
export async function requestProjectCreation(request: ProjectCreationRequest): Promise<CreatedProject> {
  return await machineExchange<CreatedProject>(request, { type: "project.create", repository: request.repository }, "The machine stopped answering. If it finished the clone, the project appears in its list.", (bytes, settle) => {
    const answer = decodeJsonFrame(decodeProjectCreationAnswer, new TextDecoder().decode(bytes))
    switch (answer.type) {
      case "project.opening":
        request.onOpening({ placementId: answer.placementId, projectLabel: answer.projectLabel })
        return
      case "project.created":
        settle(Effect.succeed({ placementId: answer.placementId, projectLabel: answer.projectLabel }))
        return
      case "project.failed":
        settle(Effect.fail(new Error(answer.message)))
        return
    }
  })
}

/** Asks a paired machine which project `placementId`, an id of a release
 *  before 2026-11-25, names, and resolves to that project's current id, or
 *  to undefined when the machine records no such project. The question
 *  travels sealed, so the relay never sees the earlier id again.
 *  Compatibility: last written by v0.1.4. */
export async function resolveLegacyPlacement(address: MachineChannelAddress, placementId: string): Promise<string | undefined> {
  return await machineExchange<string | undefined>(address, { type: "placement.resolve", placementId }, "The machine stopped answering.", (bytes, settle) => {
    settle(Effect.succeed(decodeJsonFrame(decodePlacementResolved, new TextDecoder().decode(bytes)).placementId))
  })
}

/** A sealed refusal from the machine, distinct from a lost reply. */
export class ProjectControlFailure extends Error {
  readonly reason: typeof ProjectControlFailedSchema.Type["reason"]

  constructor(message?: string, options?: ErrorOptions & Pick<typeof ProjectControlFailedSchema.Type, "reason">) {
    super(message, options)
    this.reason = options?.reason
  }
}

/** Controls one offered project without attaching to it. Only an explicit
 *  open may undo a release. A channel failure leaves the outcome unknown:
 *  query status rather than replaying the action. On version 137 or later,
 *  discover distinguishes a pending removal from ordinary release. Confirm
 *  also accepts a missing listing after a known removal request. */
export async function controlProject(address: MachineChannelAddress, placementId: string, action: ProjectAction, removal?: typeof ProjectControlSchema.Type["removal"]): Promise<ProjectState> {
  return machineExchange<ProjectState>(address, { type: "project.control", placementId, action, ...(removal ? { removal } : {}) }, "The machine stopped answering. Check the project status.", (bytes, settle) => {
    const answer = decodeJsonFrame(decodeProjectState, new TextDecoder().decode(bytes))
    settle(answer.type === "project.failed" ? Effect.fail(new ProjectControlFailure(answer.message, answer)) : Effect.succeed(answer.state))
  })
}

/** Removes only an unused project. A lost answer leaves the outcome unknown. */
export function forgetProject(address: MachineChannelAddress, placementId: string, signal: AbortSignal): Promise<ForgetProjectOutcome> {
  return machineExchange<ForgetProjectOutcome>(address, { type: "project.forget", placementId }, "The machine stopped answering.", (bytes, settle) => {
    const answer = decodeJsonFrame(decodeProjectForgot, new TextDecoder().decode(bytes))
    settle(answer.type === "project.failed" ? Effect.fail(new Error(answer.message)) : Effect.succeed(answer.outcome))
  }, signal)
}

/** Changes the preset without opening the project. Rejects on refusal or a lost reply. */
export function setProjectColor(address: MachineChannelAddress, placementId: string, slot: number, signal: AbortSignal): Promise<void> {
  return machineExchange<void>(address, { type: "project.color", placementId, slot }, "The machine stopped answering.", (bytes, settle) => {
    const answer = decodeJsonFrame(decodeProjectColored, new TextDecoder().decode(bytes))
    settle(answer.type === "project.failed" ? Effect.fail(new Error(answer.message)) : Effect.void)
  }, signal)
}

/** A single JSON list can span sealed frames. A final newline ends it;
 *  disconnecting before that rejects the read, never returning a partial list. */
export function readProjectOffers(address: MachineChannelAddress, signal: AbortSignal): Promise<typeof ProjectOffersSchema.Type> {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let list = ""
  return machineExchange(address, { type: "project.offers" }, "The machine stopped answering.", (bytes, settle) => {
    const more = bytes.at(-1) !== 10
    list += decoder.decode(bytes, { stream: more })
    if (!more) settle(Effect.succeed(decodeJsonFrame(decodeOffers, list)))
  }, signal)
}

/** Opens an entry the machine offered to this pairing. Success names a
 *  placement, not the account's project id. A lost reply rejects the call. */
export function addOfferedProject(address: MachineChannelAddress, id: string, signal: AbortSignal): Promise<typeof AddProjectResultSchema.Type> {
  return machineExchange(address, { type: "project.add", id }, "The machine stopped answering. Check the project list.", (bytes, settle) => {
    settle(Effect.succeed(decodeJsonFrame(decodeAdded, new TextDecoder().decode(bytes))))
  }, signal)
}

/** Delivers sealed account feed bytes without decoding partial lines or UTF-8.
 *  An empty sealed frame reports revocation. Other disconnects are retryable. */
export function connectAccountFeed(address: MachineChannelAddress, onData: (chunk: Uint8Array) => void, signal: AbortSignal): Promise<void> {
  return machineExchange<void>(address, { type: "account.feed" }, "The machine stopped answering.", (bytes, settle) => {
    if (!bytes.length) settle(Effect.fail(new RelayRefusal("device_not_paired")))
    else if (!signal.aborted) onData(bytes)
  }, signal)
}

/** Lists released source placements and those absent from the other paired
 *  lane. A sealed refusal rejects with ProjectControlFailure. */
export function discoverReleasedProjects(address: MachineChannelAddress): Promise<ReleasedProjects> {
  return transfer(address, { type: "project.releases" }, decodeDiscovery, (answer) => answer.projects)
}

/** Requests a short-lived offer for this device and one released placement.
 *  A sealed refusal rejects with ProjectControlFailure. */
export function offerProject(address: MachineChannelAddress, placementId: string): Promise<ProjectOffer> {
  return transfer(address, { type: "project.offer", placementId }, decodeOffer, (answer) => answer.offer)
}

/** Spends the offer at the paired destination and returns its placement id.
 *  A sealed refusal rejects with ProjectControlFailure. Never replay a lost
 *  reply: check the destination's list instead. */
export function consumeProjectOffer(address: MachineChannelAddress, ticket: string): Promise<string> {
  return transfer(address, { type: "project.consume", ticket }, decodeConsume, (answer) => answer.placementId)
}

function transfer<A extends TransferSuccess, T>(address: MachineChannelAddress, request: ProjectTransfer, decode: (input: unknown) => A | typeof ProjectControlFailedSchema.Type, result: (answer: A) => T): Promise<T> {
  return machineExchange<T>(address, request, "The machine stopped answering. Check the project list.", (bytes, settle) => {
    const answer = decodeJsonFrame(decode, new TextDecoder().decode(bytes))
    settle(answer.type === "project.failed" ? Effect.fail(new ProjectControlFailure(answer.message, answer)) : Effect.succeed(result(answer)))
  })
}

/** One request on the machine placement's sealed channel. `read` takes each
 *  answer's bytes and settles the outcome; an answer it cannot decode fails
 *  the exchange, and a channel that ends first fails it with `ended`. */
async function machineExchange<A>(address: MachineChannelAddress, ask: MachineRequest, ended: string, read: (bytes: Uint8Array, settle: (outcome: Effect.Effect<A, Error>) => void) => void, signal?: AbortSignal): Promise<A> {
  const channel = await attachDeviceChannel(address.relay, address.runtimeId, machinePlacementId(address.runtimeId), address.device, undefined, signal).catch((cause: unknown) => {
    if (cause instanceof RelayRefusal && cause.reason === "device_not_paired") address.onUnpaired?.(cause)
    throw cause
  })
  try {
    const exchange = Effect.scoped(Effect.gen(function*() {
      const inner = yield* Socket.fromTransformStream(Effect.succeed(channel.streams))
      const sealed = sealedSocket(inner, { role: "device", publicKey: address.device.publicKey, sign: address.device.sign }, { kind: "paired", publicKey: fromBase64Url(address.runtimePublicKey) })
      const outcome = yield* Deferred.make<A, Error>()
      const settle = (result: Effect.Effect<A, Error>) => { Deferred.doneUnsafe(outcome, result) }
      yield* Effect.forkScoped(Stream.runForEach(Socket.toStream(sealed.socket), (bytes) => Effect.sync(() => {
        try {
          read(bytes, settle)
        } catch {
          settle(Effect.fail(new Error("The machine answered in a way this Flywheel cannot read.")))
        }
      })).pipe(Effect.ensuring(Effect.sync(() => settle(Effect.fail(new Error(ended)))))), { startImmediately: true })
      const { write } = yield* sealed.socket.writer
      yield* sealed.established
      yield* write(new TextEncoder().encode(JSON.stringify(ask)))
      return yield* Deferred.await(outcome)
    })).pipe(Effect.mapError((cause) => cause instanceof Error ? cause : new Error(String(cause))))
    return await Effect.runPromise(ask.type !== "account.feed" && ask.type !== "project.create" && ask.type !== "placement.resolve"
      ? exchange.pipe(Effect.timeoutOrElse({ duration: RELAY_PROJECT_START_TIMEOUT_MS, orElse: () => Effect.fail(new Error(ended)) }))
      : exchange, { signal })
  } finally {
    channel.ws.close(1000)
  }
}
