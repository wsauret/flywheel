import { createHash } from "node:crypto"
import { systemPromptOverrideEffect } from "../../../../infra/definitions/definition-resolution.js"
import type { NotificationEpisodeInput } from "../../../../infra/substrate/events/notification-episode.js"
import type { FirstSeenOverride } from "../../../../workflows/definitions/override-baselines.js"

/** Tells the person what their system prompt file changes when Flywheel first sees the file (PI-AGENT-186). It is a
 *  statement of a fact, not of a condition that ends, so nothing resolves it. */
export function systemPromptFileNotice(notify: (episode: NotificationEpisodeInput) => void): (override: FirstSeenOverride) => void {
  return (override) => {
    const message = systemPromptOverrideEffect(override)
    if (message === undefined) return
    const sourceId = `system-prompt-file:${createHash("sha256").update(override.path).digest("hex")}`
    notify({ type: "raise", occurrence: { sourceId, title: "Your system prompt file is in use", message, severity: "warning" } })
  }
}
