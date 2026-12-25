import { expect, it } from "bun:test"
import { buildSystemPrompt, buildSystemPromptParts } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js"
import { renderSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { promptOptions } from "../../../../../helpers/prompt-capabilities.js";

const activeFragment = "## Experiment Mode (ACTIVE)\nEXPERIMENT_FRAGMENT_MARKER"

it("includes the experiment fragment once in the session tier only for an active request", () => {
  const options = promptOptions({ corePrompt: "core", tools: [], promptKind: "chat" })
  expect(renderSystemPrompt(buildSystemPrompt(options))).not.toContain("Experiment Mode (ACTIVE)")
  expect(buildSystemPromptParts(options).some((part) => part.label === "experiments-active")).toBe(false)

  const active = { ...options, moduleFragments: [{ id: "experiments-active", text: activeFragment }] }
  expect(renderSystemPrompt(buildSystemPrompt(active)).split(activeFragment)).toHaveLength(2)
  expect(buildSystemPromptParts(active)).toContainEqual({ label: "experiments-active", text: activeFragment, tier: "session", change: "replace", runs: [{ section: "experiments-active", text: activeFragment }] })
})
