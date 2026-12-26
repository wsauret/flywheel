/**
 * Saves a host's running work for the next build at a planned replacement, and continues the work that a previous build
 * saved (ARCH-TOOLS-090).
 *
 * The kernel knows such work only as background work that states how it is saved (`CrossingWork`) and as a tool whose module
 * continues it (`RuntimeTool.savedWork`). The module owns the private file, and the payload of the row. This owner writes
 * the row, claims it, gives the work the end of each command that it waits for, and reports work that cannot continue.
 *
 * Saved work joins the registry as soon as its host adopts it, so the turn waits for it as for any background work. It
 * continues once the agent's loop lends a dispatch context, because only that loop knows the tools that the agent may
 * call. Until the work claims its row, the row stands unclaimed, so another replacement loses nothing. The write that
 * records the end of the work, or the report that it cannot continue, retires the row.
 */

import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { resolveSavedWorkFile } from "../../../infra/platform/files/paths.js"
import { awaitWithAbortSignal } from "../../../infra/timing/abort.js"
import type { BackgroundWorkRegistry, CrossingTask } from "../../session/control/background-work/background-work.js"
import type { BackgroundWorkResult } from "../../session/control/background-work/background-work-types.js"
import { backgroundScriptMeta } from "../../session/control/background-work/background-scripts.js"
import { holdQueuedBackgroundNotification, type HeldBackgroundNotification } from "../../session/conversation/queued-background-notifications.js"
import { commandHandoversOfAsync } from "../../session/command-handover.js"
import { claimSavedWork, dropSavedWork, forgetCommand, readSavedWork, savedWorkOf, storeCommandEnd, writeSavedWork, type CommandEnd, type CrossingWork, type SavedWorkRow } from "../../session/control/saved-work.js"
import type { TrackedCommand } from "../tools/bash/execution/managed-command.js"
import type { ContinuedWork, RuntimeTool, ToolDispatchContext } from "../tools/types.js"
import { commandEndOf, LOST_COMMAND_END } from "./command-end.js"
import type { ConversationCommandHost } from "./command-handover.js"
import { cannotContinue, commandsStillRunning, CRASHED, endedReport, releaseChildren, removeSavedFile } from "./saved-work-end.js"

const log = Log.create({ service: "saved-work" })

/** What the loop of the conversation lends saved work, so that it continues with the tools that the agent may call now. */
export interface SavedWorkDispatch {
  /** The tool that continues the work of a module, as a fresh plan offers it with no model request, and the dispatch context
   *  under that plan of the call that started the work. Undefined when the agent has no such tool now. */
  tool(module: string): Promise<LentTool | undefined>
}

interface LentTool {
  readonly tool: RuntimeTool & { readonly savedWork: NonNullable<RuntimeTool["savedWork"]> }
  readonly context: (call: { readonly toolUseId: string; readonly modelRequestId?: string }) => ToolDispatchContext
}

export interface SavedWorkOwner {
  /** Takes the end of a command that saved work waits for, and settles once the end is stored. Undefined when the end
   *  belongs to the conversation. */
  takeCommandEnd(command: TrackedCommand, result: BackgroundWorkResult): Promise<void> | undefined
  /** The saved work that waits for a command, by the process id of each. */
  waiterOf(commandId: string): string | undefined
  /** Registers each piece of work that a previous build saved for the conversation. Call it before the commands of the
   *  conversation are adopted, so that the end of each one finds the work that waits for it. */
  adopt(): Promise<void>
  /** Hears that a pass which adopts the commands of the conversation ended. */
  commandsAdopted(): void
  /** Continues the adopted work, now and as it is adopted, with what the running loop lends. */
  continueWith(dispatch: SavedWorkDispatch): void
  /** Settles once a loop lent its tools, or once the adopted work that waits for one ended. Nothing when no work waits. */
  lent(): Promise<void> | undefined
  /** Ends the adopted work that waits for a loop, because none could start. Nothing when a loop lent its tools, or when the
   *  next build takes the work. */
  abandon(reason: string): Promise<void>
  /** Saves each running piece of work that states how, for a host that closes for a planned replacement. Nothing when no such
   *  work runs, so that the close goes on at once. */
  save(): Promise<void> | undefined
  /** Settles once each end of a command that saved work took is in the row of that work. */
  settled(): Promise<void>
}

/** A command that saved work of this host waits for. */
interface Waiter {
  /** The process id of the work. */
  readonly work: string
  readonly end: PromiseWithResolvers<CommandEnd>
  /** The end, once the command ended here. */
  observed?: Promise<CommandEnd>
  /** The work ended and stopped the command, so nobody hears of its end. */
  discarded?: true
}

/** One adopted piece of work, until it ends or is saved again. */
interface Adopted {
  readonly row: SavedWorkRow
  readonly result: PromiseWithResolvers<BackgroundWorkResult>
  /** Settles once the work continues or ended. */
  readonly taken: PromiseWithResolvers<void>
  /** The attempt to continue it. Its presence is the fence against a second one. */
  attempt?: { readonly stop: AbortController; readonly ended: Promise<void> }
  /** Set once this host marked the row, which a crashed host did before it. */
  claimed: boolean
  /** Set once another consumer turned out to have the row. */
  lost?: true
  /** The end of the work without a run of it here. */
  ending?: Promise<void>
  /** Set once the module continues the work. */
  continued?: ContinuedWork
  /** The removal of the file that the work continued from. */
  removed?: Promise<void>
  /** Why the work must end, for a stop that came before it continued. */
  stopped?: string
}

const STOPPED = "was stopped after a restart, before it continued."

export function createSavedWorkOwner(tasks: BackgroundWorkRegistry, host: ConversationCommandHost): SavedWorkOwner {
  const { authority, sessionId, conversationId } = host
  const { projectionReader: reader, writer, projectRoot, handsOver } = authority
  const store = { reader, writer }
  /** The adopted work by process id. */
  const adopted = new Map<string, Adopted>()
  /** The commands that saved work waits for, by process id. It is empty unless this host adopted or saves such work, so an
   *  ordinary end of a command costs one lookup. */
  const waiters = new Map<string, Waiter>()
  let dispatch: SavedWorkDispatch | undefined
  /** What the loop lends each module, shared by all of its work. */
  let lent = new Map<string, Promise<LentTool | undefined>>()
  const firstLoan = Promise.withResolvers<void>()
  const firstPass = Promise.withResolvers<void>()
  let saving: Promise<void> | undefined
  const stores = new Set<Promise<void>>()

  const keyOf = (processId: string) => ({ sessionId, processId })
  const fileOf = (processId: string): string => resolveSavedWorkFile(projectRoot, sessionId, processId)
  const reported = { deliverNotification: async (notification: HeldBackgroundNotification) => tasks.deliverDurableSubagentNotification(notification) !== undefined }
  const waitFor = (commandId: string, work: string, end?: CommandEnd): Waiter => {
    const waiter: Waiter = { work, end: Promise.withResolvers() }
    if (end) waiter.end.resolve(end)
    waiters.set(commandId, waiter)
    return waiter
  }

  /** Gives a command end that the work did not take to the conversation. A repeat of the key is delivered once. */
  const deliver = async ({ completion }: CommandEnd): Promise<void> => {
    if (completion === undefined) return
    await holdQueuedBackgroundNotification(writer, sessionId, conversationId, completion.text, completion.key)
    await host.deliver(completion)
  }

  /** Ends the wait for each command of `processId`. One that runs is work of the conversation from now on, which hears of its
   *  end. Gives the ends that came meanwhile. */
  const releaseCommands = async (processId: string): Promise<ReadonlyMap<string, CommandEnd>> => {
    const observed: (readonly [string, Promise<CommandEnd>])[] = []
    for (const [commandId, waiter] of waiters) {
      if (waiter.work !== processId || waiter.discarded) continue
      waiters.delete(commandId)
      if (waiter.observed) observed.push([commandId, waiter.observed])
      else tasks.listReleased(commandId)
    }
    return new Map(await Promise.all(observed.map(async ([commandId, end]) => [commandId, await end] as const)))
  }

  const leave = ({ row: { processId }, taken }: Adopted): void => {
    adopted.delete(processId)
    taken.resolve()
  }

  /** Marks the row of the work, unless this host or a crashed one did. False when another consumer has the work. */
  const claim = async (work: Adopted): Promise<boolean> => {
    if (work.claimed) return true
    const row = await claimSavedWork(store, keyOf(work.row.processId))
    if (row === undefined) {
      work.lost = true
      return false
    }
    work.claimed = true
    for (const { processId, end } of row.commands) if (end) waiters.get(processId)?.end.resolve(end)
    return true
  }

  const reportUnrun = async (work: Adopted, reason: string): Promise<void> => {
    const { processId } = work.row
    if (work.lost || !await claim(work)) {
      leave(work)
      tasks.detach(processId)
      await releaseCommands(processId)
      return
    }
    leave(work)
    const row = await readSavedWork(reader, keyOf(processId)) ?? work.row
    const observed = await releaseCommands(processId)
    const commands = row.commands.map((command) => {
      const end = command.end ?? observed.get(command.processId)
      return { processId: command.processId, ...(end ? { end } : {}) }
    })
    const running = await commandsStillRunning(reader, { ...row, commands }, tasks.liveCommands())
    await removeSavedFile(projectRoot, row)
    const children = await releaseChildren(authority, row, reported)
    for (const { end } of commands) if (end) await deliver(end)
    log.info("saved work ended without continuing", { sessionId, processId, toolUseId: row.toolUseId, reason, commands: commands.length, running: running.length, children: children.length })
    work.result.resolve(endedReport(row, reason, { running, children }))
  }

  /** Ends work that does not run with its one report, which states what the work did and gives what it waited for back to the
   *  conversation. Work that another consumer has only leaves this host. */
  const endUnrun = (work: Adopted, reason: string): Promise<void> => {
    work.ending ??= reportUnrun(work, reason).catch(work.result.reject)
    return work.ending
  }

  /** What the loop lends the work of `module`. The first plan can miss tools whose source still starts, such as an external
   *  server that connects, so a second one follows once each source started. */
  const lend = (from: SavedWorkDispatch, module: string): Promise<LentTool | undefined> => {
    const lending = lent.get(module) ?? (async () => {
      await (await from.tool(module))?.tool.savedWork.ready()
      return await from.tool(module)
    })()
    lent.set(module, lending)
    return lending
  }

  const continueWork = async (work: Adopted, from: SavedWorkDispatch, signal: AbortSignal): Promise<void> => {
    const { row } = work
    const { processId, toolUseId, startedAtMs, payload } = row
    const lentTool = await awaitWithAbortSignal(lend(from, row.module), signal)
    if (handsOver()) return
    if (lentTool === undefined) return await endUnrun(work, cannotContinue("the tool that started it is not available to this agent now"))
    let continued: Awaited<ReturnType<LentTool["tool"]["savedWork"]["continue"]>>
    try {
      continued = await lentTool.tool.savedWork.continue({
        processId, toolUseId, startedAtMs, payload, signal,
        path: fileOf(processId),
        claim: () => claim(work),
        commandEnd: (commandId) => waiters.get(commandId)?.end.promise ?? Promise.resolve(LOST_COMMAND_END),
        commandTaken(commandId) {
          waiters.delete(commandId)
          keep(forgetCommand(store, keyOf(processId), commandId), commandId).catch(() => {})
        },
        stopCommand(commandId) {
          const waiter = waiters.get(commandId)
          if (waiter === undefined) return
          // A command that no owner here can stop goes on, and its end belongs to the conversation.
          if (waiter.observed || tasks.terminateProcess(commandId, "runtime") === "refused") waiters.delete(commandId)
          else waiter.discarded = true
        },
      }, { ...lentTool.context(row), toolUseId })
    } catch (error) {
      if (signal.aborted && !work.claimed) return
      return await endUnrun(work, cannotContinue(`its saved state could not be used: ${errorMessage(error)}`))
    }
    if (continued === undefined) return work.lost ? await endUnrun(work, "") : undefined
    if ("refused" in continued) return await endUnrun(work, cannotContinue(continued.refused))
    work.continued = continued
    work.taken.resolve()
    if (work.stopped !== undefined) continued.stop(work.stopped)
    void follow(work, continued).catch(work.result.reject)
    void endLostWaits().catch((error: unknown) => { log.warn("the commands that saved work waits for could not be checked", { sessionId, processId, error: errorMessage(error) }) })
  }

  /** Follows continued work to its end. */
  const follow = async (work: Adopted, { begun, done }: ContinuedWork): Promise<void> => {
    const { row } = work
    const how = await begun
    if (typeof how === "object") {
      delete work.continued
      return await endUnrun(work, work.stopped === undefined ? cannotContinue(how.refused) : STOPPED)
    }
    // A save that began meanwhile writes a file of the same name.
    if (saving === undefined) work.removed = removeSavedFile(projectRoot, row)
    const result = await done
    if (how === "ended") await releaseChildren(authority, row, reported)
    leave(work)
    // An end that the work did not take is as silent as any result that a script did not read. A save gives it back.
    if (saving === undefined) await releaseCommands(row.processId)
    work.result.resolve(result)
  }

  const start = (work: Adopted): void => {
    const from = dispatch
    if (from === undefined || work.attempt || work.claimed || work.ending || work.stopped !== undefined) return
    const stop = new AbortController()
    const ended = continueWork(work, from, stop.signal).catch((error: unknown) => {
      if (stop.signal.aborted) return
      log.warn("saved work could not continue now; it is left for the next run of its conversation", { sessionId, processId: work.row.processId, error: errorMessage(error) })
    }).then(() => {
      delete work.attempt
      // A loop that came meanwhile can lend what this one could not.
      if (dispatch !== from) start(work)
    })
    work.attempt = { stop, ended }
  }

  /** Ends an attempt that did not claim the work yet, and settles once nothing of it follows. */
  const cancel = async ({ attempt, claimed }: Adopted): Promise<void> => {
    if (!claimed) attempt?.stop.abort(new Error("The work goes on no more here."))
    await attempt?.ended
  }

  /** Stops work that a previous build saved. Before it continues, its end is a report too. */
  const stop = async (work: Adopted, source: string): Promise<void> => {
    work.stopped = source === "runtime" ? "The script ended because Flywheel closed or restarted its session." : "The script was stopped before it ended."
    if (work.continued) return work.continued.stop(work.stopped)
    await cancel(work)
    if (work.continued === undefined) await endUnrun(work, STOPPED)
  }

  /** Ends the wait of continued work for each command that no build holds and whose end nobody kept, such as one whose
   *  handover failed. Another consumer that retired the handover stored the end in the row. */
  const endLostWaits = async (): Promise<void> => {
    const gone = (): string[] => [...waiters].flatMap(([commandId, { work, observed }]) =>
      observed === undefined && adopted.get(work)?.continued && !tasks.liveCommands().has(commandId) ? [commandId] : [])
    if (gone().length === 0) return
    const handedOver = new Set((await commandHandoversOfAsync(reader, sessionId, conversationId)).map(({ row }) => row.processId))
    for (const commandId of gone()) {
      const waiter = waiters.get(commandId)
      if (waiter === undefined || handedOver.has(commandId)) continue
      const row = await readSavedWork(reader, keyOf(waiter.work))
      waiter.end.resolve(row?.commands.find(({ processId }) => processId === commandId)?.end ?? LOST_COMMAND_END)
    }
  }

  /** Follows a write of a row that the close of this host waits for. The answer settles as the write does. */
  const keep = (write: Promise<unknown>, commandId: string): Promise<void> => {
    const stored = write.then(() => {}, (error: unknown) => { log.warn("the end of a command could not be kept for the work that waits for it", { sessionId, processId: commandId, error: errorMessage(error) }) })
      .finally(() => { stores.delete(stored) })
    stores.add(stored)
    return write.then(() => {})
  }

  const takeCommandEnd = (command: TrackedCommand, result: BackgroundWorkResult): Promise<void> | undefined => {
    const { id, parentToolUseId } = command.meta
    let waiter = waiters.get(id)
    if (waiter === undefined && handsOver() && parentToolUseId !== undefined) {
      const task = crossing.get(parentToolUseId)
      if (task?.crossing.awaits(command.meta)) waiter = waitFor(id, task.meta.id)
    }
    if (waiter === undefined) return undefined
    if (waiter.discarded) {
      waiters.delete(id)
      return Promise.resolve()
    }
    const { work, end: { resolve } } = waiter
    const end = commandEndOf(command, result)
    waiter.observed = end
    return keep((async () => {
      const commandEnd = await end
      try {
        // The write of the row reads the ends that came before it.
        await saving
        await storeCommandEnd(store, keyOf(work), id, commandEnd)
      } finally {
        resolve(commandEnd)
      }
    })(), id)
  }
  const crossing = tasks.crossReplacements({ holds: (commandId) => waiters.has(commandId), takeEnd: takeCommandEnd })

  /** Saves one piece of work, or gives the ends that it took back to the conversation. */
  const saveOne = async (toolUseId: string, { meta, startedAtMs, crossing: { module, save } }: CrossingTask): Promise<void> => {
    const { id: processId, parentToolUseId, modelRequestId, description } = meta
    const saved = await save(fileOf(processId), async ({ commands, ...state }, signal) => {
      const row = {
        sessionId, conversationId, processId, module, toolUseId, description, startedAtMs, ...state,
        ...(parentToolUseId ? { parentToolUseId } : {}), ...(modelRequestId ? { modelRequestId } : {}),
        commands: await Promise.all(commands.map(async (commandId) => {
          const end = await (waiters.get(commandId) ?? waitFor(commandId, processId)).observed
          return { processId: commandId, ...(end ? { end } : {}) }
        })),
      }
      signal.throwIfAborted()
      const written = writeSavedWork(writer, row)
      // The work ended here when its time was up, so a row that lands after that is void.
      void written.then(() => signal.aborted ? dropSavedWork(writer, row) : undefined).catch(() => {})
      await awaitWithAbortSignal(written, signal)
      // The next build publishes the end of the work.
      tasks.detach(processId)
    }).catch((error: unknown) => {
      log.warn("work could not be saved for the next build; it ends with this runtime", { sessionId, processId, error: errorMessage(error) })
      return false
    })
    if (saved) return
    const ends = releaseCommands(processId)
    await removeSavedFile(projectRoot, { sessionId, processId })
    for (const end of (await ends).values()) await deliver(end)
  }

  const saveAll = async (): Promise<void> => {
    await Promise.all([...adopted.values()].map(async (work) => {
      await cancel(work)
      // The file of this save has the same name.
      await work.removed
      // A row that nothing claimed stands as it is, and so do the commands that it names.
      if (!work.claimed && work.ending === undefined) tasks.detach(work.row.processId)
    }))
    await Promise.all([...crossing].map(([toolUseId, task]) => saveOne(toolUseId, task)))
  }

  const adoptRow = (row: SavedWorkRow): void => {
    const { processId, module } = row
    const work: Adopted = { row, claimed: row.claimed === true, result: Promise.withResolvers(), taken: Promise.withResolvers() }
    adopted.set(processId, work)
    const own: CrossingWork = {
      module,
      awaits: (command) => work.continued?.crossing.awaits(command) ?? false,
      save: async (path, write) => await work.continued?.crossing.save(path, write) ?? false,
    }
    tasks.track({
      done: work.result.promise, meta: backgroundScriptMeta(row), startedAtMs: row.startedAtMs, crossing: own,
      script: () => work.continued?.script,
      kill: { run: (source) => stop(work, source) },
    })
    if (work.claimed) {
      // The commands that the row names report to the conversation, so its report waits for the pass that adopts them.
      void firstPass.promise.then(() => endUnrun(work, cannotContinue(CRASHED)))
      return
    }
    for (const { processId: commandId, end } of row.commands) waitFor(commandId, processId, end)
    start(work)
  }

  return {
    takeCommandEnd,
    waiterOf: (commandId) => {
      const waiter = waiters.get(commandId)
      return waiter?.discarded ? undefined : waiter?.work
    },
    async adopt() {
      for (const row of await savedWorkOf(reader, sessionId)) if (row.conversationId === conversationId && !adopted.has(row.processId)) adoptRow(row)
    },
    commandsAdopted() {
      firstPass.resolve()
      void endLostWaits().catch((error: unknown) => { log.warn("the commands that saved work waits for could not be checked", { sessionId, error: errorMessage(error) }) })
    },
    continueWith(next) {
      dispatch = next
      lent = new Map()
      firstLoan.resolve()
      for (const work of adopted.values()) start(work)
    },
    lent() {
      const waiting = [...adopted.values()].filter(({ claimed }) => !claimed)
      if (dispatch !== undefined || waiting.length === 0) return undefined
      return Promise.race([firstLoan.promise, Promise.all(waiting.map(({ taken }) => taken.promise)).then(() => {})])
    },
    async abandon(reason) {
      if (dispatch !== undefined || handsOver()) return
      await Promise.all([...adopted.values()].map(async (work) => {
        await cancel(work)
        if (work.continued === undefined) await endUnrun(work, cannotContinue(reason))
      }))
    },
    save() {
      if (crossing.size === 0) return undefined
      saving = saveAll()
      return saving
    },
    async settled() {
      while (stores.size > 0) await Promise.all(stores)
    },
  }
}
