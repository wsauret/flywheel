/** The commands of a cloud machine in their session's registry (ARCH-TOOLS-095). The machine owns each process, log, and
 *  deadline. The registry has one entry for it and owns its notices, waits, and client rows, and the machine keeps each end
 *  and watch event until their notice is held durably. */

import { Log } from "../../../../infra/diagnostics/log.js"
import { watchEndKey } from "../../../../infra/substrate/events/watch-notices.js"
import type { MachineCommand } from "../../../agent-runtime/tools/bash/execution/managed-command.js"
import { NEVER_HELD } from "../../../agent-runtime/tools/bash/execution/processor-claims.js"
import type { ToolResult } from "../../../agent-runtime/tools/types.js"
import type { BackgroundOutputRequest } from "../../../session/control/background-work/background-work-processes.js"
import type { BackgroundKillSource, BackgroundWorkResult, ToolCallIdentity } from "../../../session/control/background-work/background-work-types.js"
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js"
import { MalformedMessage } from "../messages/envelope.js"
import type { WireCommand, WireEvent, WireResult } from "../messages/values.js"
import type { EvidencePaths } from "./evidence-paths.js"
import type { MachineCalls } from "./machine-calls.js"
import type { MachinePaths } from "./machine-paths.js"

const log = Log.create({ service: "cloud-machine-commands" })

/** How long a status question waits for a machine that cannot be reached. */
const STATUS_MS = 5_000
/** How often a watch event is offered again while the registry holds watch events. */
const HELD_EVENTS_MS = 500

const LOST: BackgroundWorkResult = { status: "failed", content: "The cloud machine that ran this command is lost, so nobody knows how the command ended. What it changed there since the last copy of the machine's files is lost too." }

export interface MachineCommandsInput {
  readonly registry: Pick<BackgroundWorkRegistry, "track" | "detach" | "liveCommands" | "deliverWatchEvent">
  readonly ask: MachineCalls["ask"]
  /** The shell call that this session made under an identity, if it made one. */
  readonly shellCall: (toolUseId: string) => Promise<ToolCallIdentity | undefined>
  /** Tells the machine that this computer holds an event durably. */
  readonly confirm: (event: number) => void
  readonly paths: Pick<MachinePaths, "toHome" | "textToHome">
  readonly evidence: EvidencePaths
  /** The tool result of a script call that held its command, as this computer reads it. */
  readonly toResult: (result: WireResult) => ToolResult
  readonly clockOffsetMs: () => number
}

type EventOf<Kind extends WireEvent["kind"]> = Extract<WireEvent, { kind: Kind }>

/** Each event waits for the one before it.
 *  @throws {MalformedMessage} For a command that no shell call of this session can have started. */
export interface MachineCommands {
  tracked(event: EventOf<"tracked">, number: number): Promise<void>
  watched(event: EventOf<"watch">, number: number): Promise<void>
  settled(event: EventOf<"settled">, number: number): Promise<void>
  /** Ends every command here whose end the machine did not tell, because the machine is lost. No event comes after it. */
  fail(): void
  /** Leaves every command to the machine and to the next runtime. */
  leave(): void
}

interface Entry {
  readonly command: MachineCommand
  readonly end: PromiseWithResolvers<BackgroundWorkResult>
  readonly callResult: PromiseWithResolvers<ToolResult | undefined>
  /** The watch events that the registry did not take yet. */
  readonly events: { readonly number: number; readonly event: EventOf<"watch">["event"] }[]
  heldMs: number
  /** Who asked for a stop, here or on the machine. The command can have ended before the machine heard of it. */
  stoppedBy: BackgroundKillSource | undefined
  /** The end that waits for the watch events before it, with who the machine says stopped the command. An end that the
   *  machine told has the number of its event. */
  ending?: { readonly result: BackgroundWorkResult; readonly stoppedBy: BackgroundKillSource | undefined; readonly number?: number }
}

export function createMachineCommands({ registry, ask, shellCall, confirm, paths: { toHome, textToHome }, evidence, toResult, clockOffsetMs }: MachineCommandsInput): MachineCommands {
  const live = new Map<string, Entry>()
  let heldTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether the commands went to another runtime, for an event that was still on its way. */
  let left = false

  /** The metadata of a command, whose identities come from this computer (ARCH-BOUNDARIES-021). */
  const metaOf = async ({ meta: { id, type, description, summary, toolUseId, watch } }: WireCommand): Promise<MachineCommand["meta"]> => {
    const call = toolUseId === undefined ? undefined : await shellCall(toolUseId)
    if (toolUseId === undefined || !call) throw new MalformedMessage("The tool host tells of a command that no call of the session started.")
    for (const { meta } of registry.liveCommands().values()) if (meta.toolUseId === toolUseId) throw new MalformedMessage("The tool host tells of a second command of one call.")
    return {
      id, type, description: textToHome(description), ...(summary === undefined ? {} : { summary }), toolUseId, ...call,
      notificationKey: watch ? watchEndKey(id) : `command:${id}`, ...(watch ? { watch } : {}),
    }
  }

  const track = (wire: WireCommand, meta: MachineCommand["meta"]): Entry => {
    const { logPath, startedAtMs, deadlineAtMs, heldMs, stoppedBy } = wire
    const { id } = meta
    const offsetMs = clockOffsetMs()
    const entry: Entry = {
      command: {
        owner: "machine",
        meta,
        logPath: toHome(logPath),
        startedAtMs: startedAtMs + offsetMs,
        ...(deadlineAtMs === undefined ? {} : { deadlineAtMs: deadlineAtMs + offsetMs }),
        heldTime: { ...NEVER_HELD, heldMs: () => entry.heldMs },
        stoppedBy: () => entry.stoppedBy,
        async lastOutputAt() {
          const { value: { atMs } } = await ask({ kind: "outputAt", processId: id }, undefined, { signal: AbortSignal.timeout(STATUS_MS) }).catch(() => ({ value: { atMs: undefined } }))
          return atMs === undefined ? undefined : atMs + clockOffsetMs()
        },
        callResult: () => entry.callResult.promise,
      },
      end: Promise.withResolvers(), callResult: Promise.withResolvers(), events: [], heldMs, stoppedBy,
    }
    const { command, end } = entry
    registry.track({
      done: end.promise, meta: command.meta, command, startedAtMs: command.startedAtMs,
      // The command goes on without this host, which only loses its observer.
      hostClose: "detach",
      kill: { run: (source) => {
        entry.stoppedBy ??= source
        // The end of the command is the answer that counts. A machine that is lost ends its commands here itself.
        if (!entry.ending) void ask({ kind: "stop", processId: id, source }).catch(() => {})
      } },
      endedBy: () => entry.ending?.stoppedBy,
      readOutput: async ({ limit, offset, query }: BackgroundOutputRequest) => {
        const { value } = await ask({ kind: "output", processId: id, limit, ...(offset === undefined ? {} : { offset }), ...(query === undefined ? {} : { query }) }, undefined, { signal: AbortSignal.timeout(STATUS_MS) })
        return textToHome(value.text)
      },
      noticed: () => { if (entry.ending?.number !== undefined) confirm(entry.ending.number) },
    })
    live.set(id, entry)
    return entry
  }

  /** The entry of a command, or undefined when the commands were left to another runtime. */
  const entryOf = async (wire: WireCommand): Promise<Entry | undefined> => {
    const meta = live.has(wire.meta.id) ? undefined : await metaOf(wire)
    if (left) return undefined
    const entry = live.get(wire.meta.id) ?? (meta && track(wire, meta))
    if (entry) entry.heldMs = wire.heldMs
    return entry
  }

  /** Gives the registry each watch event in order, and then the end. A stopped watch tells nothing more (PI-AGENT-136). */
  const deliver = (id: string, entry: Entry): void => {
    const { events, command } = entry
    for (let next = events[0]; next; next = events[0]) {
      const { number, event } = next
      const held = confirm.bind(undefined, number)
      if (entry.stoppedBy !== undefined) confirm(number)
      else if (!registry.deliverWatchEvent(command.meta, { ...event, text: textToHome(event.text) }, held)) {
        heldTimer ??= setTimeout(offerAgain, HELD_EVENTS_MS)
        return
      }
      events.shift()
    }
    if (!entry.ending) return
    live.delete(id)
    entry.end.resolve(entry.ending.result)
  }

  function offerAgain(): void {
    heldTimer = undefined
    for (const [id, entry] of live) deliver(id, entry)
  }

  return {
    async tracked({ command }, number) {
      const entry = await entryOf(command)
      if (!entry) return
      // The machine tells the next runtime of each running command again, so no end is lost with this entry.
      confirm(number)
    },
    async watched({ command, event }, number) {
      const entry = await entryOf(command)
      if (!entry) return
      entry.events.push({ number, event })
      deliver(command.meta.id, entry)
    },
    async settled({ command, result, callResult }, number) {
      const entry = await entryOf(command)
      if (!entry) return
      const { status, content, executionOutputTail, exit, mutationEvidence } = result
      entry.ending = { number, stoppedBy: command.stoppedBy, result: {
        status, content: textToHome(content),
        ...(executionOutputTail === undefined ? {} : { executionOutputTail: textToHome(executionOutputTail) }),
        ...(exit === undefined ? {} : { exit }),
        ...(mutationEvidence === undefined ? {} : { mutationEvidence: evidence.evidence(mutationEvidence) }),
      } }
      entry.callResult.resolve(callResult && toResult(callResult))
      // The machine can stop a command itself, such as a watch that wrote too much.
      entry.stoppedBy ??= command.stoppedBy
      deliver(command.meta.id, entry)
    },
    fail() {
      const lost = [...live].filter(([, { ending }]) => !ending)
      if (lost.length > 0) log.warn("commands lost with their cloud machine", { commands: lost.length })
      for (const [id, entry] of lost) {
        // Nobody knows whether a stop reached the command.
        entry.ending = { result: LOST, stoppedBy: undefined }
        entry.callResult.resolve(undefined)
        deliver(id, entry)
      }
    },
    leave() {
      left = true
      clearTimeout(heldTimer)
      for (const id of live.keys()) registry.detach(id)
      live.clear()
    },
  }
}
