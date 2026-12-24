import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import type { CommandOutcome, RuntimeCommandInvocation } from "../../../../protocol/commands/command-catalog-protocol-types.js"
import type { FirstPartyModuleSnapshot } from "../../../module-contract/module-catalog.js"
import type { SessionManager } from "../../../session/manager.js"
import { readCurrentExecutionCwd } from "../../../session/metadata/session-execution-directory.js"
import { createSessionFactWriter, type SessionFactWriter } from "../../../session/persistence/session-fact-writer.js"
import type { SessionStore } from "../../../session-store/types.js"
import type { CommandCatalogProjection } from "./command-catalog-projection.js"
import { readChildSessionRunEvidence, subagentSessionActions, workflowMemberActive } from "../../../session/control/messaging/child-session-run-evidence.js"
import type { Session } from "../../../session/metadata/schemas.js"
import type { CommandSession } from "./command-host.js"
import type { DefinitionAvailabilityOwner } from "../../../config/policy/definition-availability.js"
import type { FastSwitch } from "./fast-command.js"
import { skillMethod } from "./skill-method.js"
import { offCommandRefusal } from "../../../../protocol/client/commands/off-command.js"
import { builtInCommandDeclarations, offCommandDescriptors } from "./kernel-commands.js"
import type { RuntimeSupervisor } from "../../supervisor/runtime-supervisor-types.js"

const log = Log.create({ service: "command-invoke" })

export interface CommandInvokeDeps {
  /** The published roster; its revision is the one an invocation must echo. */
  readonly catalog: Pick<CommandCatalogProjection, "snapshot">
  readonly moduleSelection: FirstPartyModuleSnapshot
  readonly manager: Pick<SessionManager, "read">
  readonly sessionStore: Pick<SessionStore, "get" | "appendSystemLine">
  readonly supervisor: Pick<RuntimeSupervisor, "activateSession" | "compactChat" | "ensureChatRunner" | "forkSession" | "interruptSession" | "requestChatContext" | "reviewChat" | "sendChat">
  /** The published skill availability a command's method resolves against. */
  readonly availability: Pick<DefinitionAvailabilityOwner, "snapshot">
  readonly projectionReader: AsyncEventStateReadSurface
  readonly eventWriter: AsyncEventWriter
  readonly directories: ProjectDirectories
  readonly authDirectory: () => string
  readonly runOwnedCommand?: OwnedCommandRunner
  readonly switchFast: (sessionId: string) => Promise<FastSwitch>
}

export interface CommandInvokeService {
  invoke(mutation: RuntimeCommandInvocation): Promise<CommandOutcome>
}

/** Executes built-in commands in the runtime (ARCH-PROTOCOL-037, ARCH-STRUCTURE-017). A command is
 *  found by id in the same enabled composition that published its descriptor,
 *  so enabling a module is the whole registration and no id is switched on
 *  here. Invocations that name a session run one at a time per session, so
 *  two commands cannot interleave their reads and turns on one conversation. */
export function createCommandInvokeService(deps: CommandInvokeDeps): CommandInvokeService {
  const lanes = new Map<string, Promise<CommandOutcome>>()

  function serialized(sessionId: string, work: () => Promise<CommandOutcome>): Promise<CommandOutcome> {
    const previous = lanes.get(sessionId) ?? Promise.resolve<CommandOutcome>({ kind: "none" })
    // `work` never rejects (execute maps every throw to a warning), so the lane
    // promise is safe to chain from and to drop without a rejection handler.
    const next = previous.then(work)
    lanes.set(sessionId, next)
    void next.then(() => { if (lanes.get(sessionId) === next) lanes.delete(sessionId) })
    return next
  }

  function chatSession(sessionId: string, executionCwd: string, facts: CommandSession["facts"]): CommandSession {
    const resident = async (): Promise<boolean> => deps.sessionStore.get(sessionId)?.kind === "chat" || await deps.supervisor.activateSession(sessionId)
    const capabilities = async () => (await deps.supervisor.ensureChatRunner(sessionId)).capabilities()
    return {
      id: sessionId,
      executionCwd,
      prompt: ({ text, label, args, context }) => deps.supervisor.requestChatContext(sessionId, { text, invocation: { label, ...(args === undefined ? {} : { args }) } }, context),
      async startMethod({ skill, label, args, context }) {
        const method = await skillMethod(skill, args, deps.availability.snapshot(), capabilities)
        if (method.kind === "unavailable") return { kind: "warning", message: `${label} cannot start the ${skill} skill: ${method.reason}.` }
        // Committed like a person's message, not as request-only context: the
        // method governs every later turn of the conversation it starts.
        const text = context === undefined ? method.text : `${method.text}\n\n${context}`
        const sent = await deps.supervisor.sendChat(sessionId, { text, invocation: { label, ...(args === undefined ? {} : { args }) } })
        return sent.ok ? { kind: "none" } : { kind: "warning", message: sent.reason }
      },
      capabilities,
      async systemLine(message, level = "info") {
        if (await resident()) deps.sessionStore.appendSystemLine(sessionId, message, level)
      },
      review: () => deps.supervisor.reviewChat(sessionId),
      interrupt: () => {
        void deps.supervisor.interruptSession(sessionId, "person").catch((error: unknown) => { log.warn("command interrupt failed", { sessionId, error: errorMessage(error) }) })
      },
      compact: () => deps.supervisor.compactChat(sessionId),
      fork: () => deps.supervisor.forkSession(sessionId),
      runtime(handle) {
        const entry = deps.sessionStore.get(sessionId)
        return entry?.kind === "chat" ? entry.runner?.moduleRuntimes?.get(handle) : undefined
      },
      async host(handle) {
        if (!await resident()) return undefined
        const runner = await deps.supervisor.ensureChatRunner(sessionId)
        return runner.chatModuleHosts.get(handle)
      },
      facts,
      readInFlight: (kinds) => deps.projectionReader.readInFlight(sessionId, kinds),
    }
  }

  async function editable(sessionId: string, session: Session): Promise<boolean> {
    switch (session.kind) {
      case "chat": return true
      case "workflow-agent": return workflowMemberActive(deps.projectionReader, session)
      case "subagent": {
        const evidence = await readChildSessionRunEvidence(deps.projectionReader, sessionId)
        return subagentSessionActions(session.lifecycleState, evidence).includes("session.send")
      }
    }
  }

  async function execute({ id, revision, sessionId, argument }: RuntimeCommandInvocation): Promise<CommandOutcome> {
    let writer: SessionFactWriter | undefined
    try {
      if (revision !== deps.catalog.snapshot().revision) return { kind: "stale" }
      const modules = deps.moduleSelection()
      const command = builtInCommandDeclarations(modules).find((candidate) => candidate.id === id)
      if (!command) return { kind: "unavailable", message: offCommandRefusal(offCommandDescriptors(modules), id) ?? `"/${id}" is not available to invoke` }

      const durable = sessionId === undefined ? undefined : await deps.manager.read(sessionId)
      const transcript = sessionId === undefined ? undefined : {
        id: sessionId,
        facts: () => (writer ??= createSessionFactWriter({ sessionId, writer: deps.eventWriter })),
      }
      if ("execute" in command && command.target) {
        if (!transcript || !durable || !await editable(transcript.id, durable)) return { kind: "unavailable", message: `"/${id}" needs an editable chat or agent.` }
        return await command.execute({ session: { ...transcript, switchFast: () => deps.switchFast(transcript.id) }, projectionReader: deps.projectionReader }, argument)
      }
      if (transcript && durable?.kind !== "chat") return { kind: "unavailable", message: `"/${id}" needs a chat session, and ${sessionId} is not one` }
      // Older clients invoke commands that now open a surface locally.
      if ("opens" in command) return { kind: "open", surface: command.opens }
      const session = transcript && durable
        ? chatSession(transcript.id, await readCurrentExecutionCwd(durable, deps.directories.projectRoot, deps.projectionReader), transcript.facts)
        : undefined
      return await command.execute({
        session,
        directories: deps.directories,
        authDirectory: deps.authDirectory,
        projectionReader: deps.projectionReader,
        runOwnedCommand: deps.runOwnedCommand,
      }, argument)
    } catch (error) {
      log.warn("command failed", { command: id, sessionId, error: errorMessage(error) })
      return { kind: "warning", message: errorMessage(error) }
    } finally {
      writer?.dispose()
    }
  }

  return {
    invoke: (mutation) => mutation.sessionId === undefined ? execute(mutation) : serialized(mutation.sessionId, () => execute(mutation)),
  }
}
