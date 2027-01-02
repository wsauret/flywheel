import { randomUUID } from "node:crypto"
import { Schema } from "effect"
import { createAgentGeneration } from "../../agent-runtime/runner/turn-host/host.js"
import { createSessionRoleResolver } from "../../agent-runtime/request/roles/session-roles.js"
import { failureTerminal, type RoleHold } from "../../agent-runtime/types.js"
import { CATCH_UP_ROLE_ID } from "../../config/roles.js"
import type { ModuleProjectTask } from "../../module-contract/module-project-task.js"
import { redactMessage } from "../../session/conversation/redact-message.js"
import { createSessionFactWriter } from "../../session/persistence/session-fact-writer.js"
import { CATCH_UP_PROMPT } from "./answer.js"
import { decodeWriteRequest, type WriteAnswer } from "./write-request.js"

/** Asks the session's catch-up role once. The request starts from nothing but the evidence. It is recorded in the
 *  session and charged to it, and no conversation holds it or its answer. */
export const writeCatchUpTask: ModuleProjectTask = {
  async run(input, { directories, models, accounting }, signal): Promise<Schema.Json> {
    const { sessionId, evidence } = decodeWriteRequest(input)
    const { createAgent, captureProviderConnection, moduleSelection } = await models(sessionId)
    const streamId = randomUUID()
    const writer = createSessionFactWriter({ sessionId, writer: accounting.writer })
    const roleHold: RoleHold = {}
    const text: string[] = []
    const host = createAgentGeneration({ createRunner: createAgent })
    try {
      const { terminal } = await host.runTurn({
        createContextOptions: () => ({
          purpose: { kind: "catch-up-summary", prompt: { kind: "literal", systemPrompt: CATCH_UP_PROMPT } },
          requestSelection: (roles) => ({ roleId: CATCH_UP_ROLE_ID, ...roles.get(CATCH_UP_ROLE_ID) }),
          resolveRoles: createSessionRoleResolver({ projectRoot: directories.projectRoot, sessionId, reader: accounting.reader, userDataRoot: directories.userDataRoot, capture: captureProviderConnection }),
          roleHold, captureProviderConnection, moduleSelection,
          ...directories,
          // A side call adds no launch value: it runs as an agent of its chat tree's shared host.
          treeRootSessionId: sessionId,
          runtimeSurfaces: {}, memorySnapshot: null,
          maxLLMCalls: 1,
          conversation: {
            kind: "replay", sessionId, providerSessionKey: streamId,
            priorMessages: [redactMessage({ kind: "user", content: evidence, origin: "system" }, false)],
            requestAccounting: { owner: { kind: "session", sessionId }, streamId, reader: accounting.reader, writer },
          },
          lifecycle: { kind: "one-shot", signal },
          onEvent: (event) => {
            if (event.type === "model.assistant_message.recorded") for (const block of event.data.message?.content ?? []) if (block.type === "text") text.push(block.text)
          },
        }),
        message: "",
        resilience: { signal },
      })
      signal.throwIfAborted()
      const failure = failureTerminal(terminal)
      return (failure === null ? { kind: "answered", text: text.join("") } : { kind: "failed", reason: failure.kind }) satisfies WriteAnswer
    } finally {
      await host.settle()
      writer.dispose()
    }
  },
}
