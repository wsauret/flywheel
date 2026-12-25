/** Moves the prompt text and the tool surfaces that older facts hold inline to
 *  the shared text store (ARCH-SUBSTRATE-055). It changes the representation
 *  alone: a rewritten fact restores to its stored payload byte for byte, or it
 *  stays as it is.
 *
 *  Readers know the inline version, because every fact without a text worth a
 *  reference keeps it. So no open waits for this pass. It runs in steps while
 *  the project is idle, and whole in the Reclaim storage run.
 *
 *  Compatibility: last written by v0.1.7. */

import { Schema } from "effect"
import { shareFactText } from "../../../infra/substrate/runtime-facts/shared-text/shared-text-facts.js"
import { ConversationPromptFixedFactSchema } from "../../session/persistence/conversation-prompt-baseline-facts.js"
import { parseProviderRequestAuditFact } from "../../session/runtime-facts/provider-request-audit-facts.js"
import { rewriteFactPage, runFactPassInSteps, settleFactPass, unreadableWhenRefused, type FactPassRun, type FactPassWriter, type FactUpgrade, type RewrittenFacts } from "./engine.js"

/** The pass's watermark, and the name under which its owner keeps how far the
 *  last run looked. */
export const SHARED_PROMPT_TEXT_PASS_ID = "shared-prompt-text"

const parsePromptFixed = Schema.decodeUnknownSync(ConversationPromptFixedFactSchema, { onExcessProperty: "error" })

/** What one step beside a live project rewrites, which bounds how long a write
 *  that arrives meanwhile waits. */
export const SHARED_PROMPT_TEXT_STEP = { rows: 256, bytes: 1024 * 1024 }

const UPGRADES: readonly FactUpgrade[] = [
  // A request that repeats its conversation's prompt holds no text.
  sharing("prompt.assembled", 5, parseProviderRequestAuditFact, '"systemPrompt":"'),
  sharing("tool_surface.selected", 5, parseProviderRequestAuditFact),
  sharing("conversation.prompt.fixed", 1, parsePromptFixed),
]

function sharing(type: string, version: number, parse: (fact: unknown) => object, mark?: string): FactUpgrade {
  return unreadableWhenRefused({
    type,
    fromVersion: version,
    ...(mark === undefined ? {} : { mark }),
    rebuild(payload, actor, payloadJson) {
      parse({ type, version, actor, payload })
      const shared = shareFactText({ type, version, payload }, payloadJson)
      if (shared === undefined) return { kind: "unreadable" }
      return { version: shared.version, actor, payload: JSON.parse(shared.payloadJson), sharedText: shared.texts }
    },
  })
}

/** Runs the pass, whose steps `writer` runs. Beside a live project each step is
 *  one `SHARED_PROMPT_TEXT_STEP`. */
export function sharePromptText(dbFile: string, writer: FactPassWriter, run: FactPassRun): Promise<RewrittenFacts> {
  return runFactPassInSteps(dbFile, SHARED_PROMPT_TEXT_PASS_ID, UPGRADES, writer, run)
}

/** The writes of the pass, for the store's one writer. */
export function sharedPromptTextWriter(dbFile: string): FactPassWriter {
  return {
    // The erase ran before this pass, so the deleted chats that the store still holds are those that a checkout of
    // Flywheel's own source keeps for good, and a few that a later erase takes with their names.
    rewrite: async (positions) => rewriteFactPage(dbFile, { migrationId: SHARED_PROMPT_TEXT_PASS_ID, upgrades: UPGRADES, rewritesDeletedChats: true }, positions),
    settle: async (examined) => settleFactPass(dbFile, SHARED_PROMPT_TEXT_PASS_ID, examined),
  }
}
