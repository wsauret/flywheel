import { Schema } from "effect"
import { PersistentModeSchema, type PersistentMode } from "../../../protocol/modules/persistent-mode.js"
import type { TranscriptCommand } from "../../module-contract/module-catalog.js"
import { createPersistentProjection } from "./state.js"

const isMode = Schema.is(PersistentModeSchema)
const status = (mode: PersistentMode) => `Persistent: ${mode.charAt(0).toUpperCase()}${mode.slice(1)}`

/** Read or change the choice for this conversation without starting a turn. */
export const persistentCommand = {
  id: "persistent",
  title: "Persistent",
  description: "Show or set how deeply this session or agent verifies its work: auto, on, or off",
  aliases: [],
  target: { kind: "transcript-in-view" },
  async execute(host, argument) {
    const session = host.session
    const current = await createPersistentProjection(host.projectionReader, session.id).replay()
    const mode = argument?.trim().toLowerCase()
    if (!isMode(mode)) {
      return {
        kind: mode ? "warning" : "message",
        message: `${status(current)}. Use /persistent auto, /persistent on, or /persistent off.`,
      }
    }
    if (mode === current) return { kind: "message", message: `${status(current)}. No change.` }
    const stored = await session.facts().record({
      type: "persistent.mode.changed", version: 1, actor: "flywheel", payload: { mode },
    })
    if (!stored) return { kind: "warning", message: "Could not save Persistent mode for this session or agent." }
    return { kind: "message", message: `${status(mode)}. Applies from the next model request.` }
  },
} satisfies TranscriptCommand
