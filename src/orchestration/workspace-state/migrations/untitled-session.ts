import type { EventPayload } from "../../../infra/substrate/store/event-store-types.js"
import { UNTITLED_SESSION_TITLE } from "../../../protocol/runtime/untitled-session.js"
import { parseSessionMetadataFact } from "../../session/metadata/session-metadata-facts.js"
import { unreadableWhenRefused, type FactUpgrade } from "./engine.js"

/** The label that releases gave a session without a title. Compatibility: last written by v0.1.7. */
const RELEASED_UNTITLED_LABEL = "New Chat"

/** Gives a stored session without a title the label that readers know. Only the creation fact holds that label by
 *  itself: every later label is a generated title or the person's own rename, and a rename keeps its words. */
export const untitledSessionUpgrade: FactUpgrade = unreadableWhenRefused({
  type: "session.created", fromVersion: 6, mark: `"label":"${RELEASED_UNTITLED_LABEL}"`,
  rebuild(stored, actor) {
    if (stored.kind !== "chat" || stored.label !== RELEASED_UNTITLED_LABEL) return { kind: "unreadable" }
    const payload: EventPayload = { ...stored, label: UNTITLED_SESSION_TITLE, ...(stored.name === RELEASED_UNTITLED_LABEL ? { name: UNTITLED_SESSION_TITLE } : {}) }
    parseSessionMetadataFact({ type: "session.created", version: 6, actor, payload })
    return { version: 6, actor, payload }
  },
})
