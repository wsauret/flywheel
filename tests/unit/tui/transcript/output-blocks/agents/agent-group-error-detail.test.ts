import { describe, expect, it } from "bun:test"
import type { CapturedFrame } from "@opentui/core"
import { testRender } from "../../../../../helpers/tui-render.js"
import { createComponent } from "solid-js/web"
import type { AgentGroupBlock as AgentGroupBlockType } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { unlandedFailureDisplay } from "../../../../../../src/infra/substrate/file-mutations/unlanded-work.js"
import flywheelThemeJson from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"

const theme = resolveTheme(flywheelThemeJson, "dark")
const LONG = "The OpenAI API key was rejected because the configured credential is invalid."

async function renderErrorBlock(width: number, detail?: string, message = LONG): Promise<{ text: string; spans: CapturedFrame }> {
  const [{ AgentGroupBlock }, { ThemeProvider }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../../src/tui/transcript/output-blocks/agents/agent-group-block.js"),
    import("../../../../../../src/tui/context/theme.js"),
    import("../../../../../../src/tui/context/tick-pool-context.js"),
  ])

  const block: AgentGroupBlockType = {
    kind: "agentGroup",
    id: "a1",
    containerKind: "subagent",
    toolUseId: "tu-a1",
    totalToolCount: 0,
    label: "Explorer",
    description: "Trace tab bar rendering",
    status: "error",
    children: [],
    failure: {
      title: "Authentication failed",
      message,
      guidance: "Run /auth to replace the credential, then retry.",
      ...(detail ? { detail } : {}),
      action: { label: "Manage credentials", command: "/auth" },
    },
    timestamp: Date.now(),
  }

  const result = await testRender(
    () =>
      createComponent(TickPoolProvider, {
        get children() {
          return createComponent(ThemeProvider, {
            mode: "dark",
            get children() {
              return createComponent(AgentGroupBlock, { block })
            },
          })
        },
      }),
    { width, height: 12 },
  )
  try {
    await result.renderOnce()
    return { text: result.captureCharFrame(), spans: result.captureSpans() }
  } finally {
    result.renderer.destroy()
  }
}

function spanContaining(frame: CapturedFrame, text: string) {
  return frame.lines.flatMap((line) => line.spans).find((span) => span.text.includes(text))
}

describe("AgentGroupBlock error detail", () => {
  it("shows the message with the provider detail in a quieter color under the line, without generic advice", async () => {
    const { text, spans } = await renderErrorBlock(120, "Provider overloaded: capacity exhausted")
    expect(text).toMatch(/^• Explorer · Trace tab bar rendering *\n  └ ✗ Failed *\n {2}The OpenAI API key was rejected[^\n]*invalid\. · Provider overloaded: cap[^\n]*… *\n *\n/)
    expect(spanContaining(spans, "Failed")?.fg.equals(theme.error)).toBe(true)
    expect(spanContaining(spans, "The OpenAI API key")?.fg.equals(theme.textSubtle)).toBe(true)
    expect(spanContaining(spans, "Provider overloaded")?.fg.equals(theme.textMuted)).toBe(true)
    expect(text).not.toMatch(/Authentication failed|Run \/auth/)
  })

  it("names the kept copy of work that did not land before the reason, also beside long file names", async () => {
    const files = ["src/orchestration/agent-runtime/runner/agent-environment.ts", "src/orchestration/workflow-host/execution/agent-callback.ts"]
    const { message, detail } = unlandedFailureDisplay({ reason: "3 landings in a row met new conflicts with newer changes in the directory", files, kept: "refs/flywheel/kept/0c91c020cace" })
    const { text } = await renderErrorBlock(180, detail, message)
    expect(text).toMatch(/did not reach the project · Flywheel kept the[^\n]*refs\/flywheel\/kept\/0c91c020cace\. 3 land/)
  })

  it("cuts the quiet line to one row, with and without a detail", async () => {
    const rows = (text: string) => text.split("\n").map((line) => line.trimEnd()).filter((line) => line !== "")
    expect(rows((await renderErrorBlock(50)).text)).toEqual(["• Explorer · Trace tab bar rendering", "  └ ✗ Failed", expect.stringMatching(/^ {2}The OpenAI API key.*…$/)])
    expect(rows((await renderErrorBlock(50, "word ".repeat(40), "Rejected.")).text)).toEqual(["• Explorer · Trace tab bar rendering", "  └ ✗ Failed", expect.stringMatching(/^ {2}Rejected\. · word .*…$/)])
  })
})
