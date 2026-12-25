import { describe, expect, it } from "bun:test"
import { turnReminders, type TurnReminderState } from "../../../../../../src/orchestration/agent-runtime/request/prompt/turn-reminders.js"
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js"

const mode = (holds: boolean, wording = "Mode"): TurnReminderState => ({
  id: "probe-mode", on: () => `${wording} is on.`, still: () => `${wording} is still on.`, off: (has) => `${wording} is off.${has("probe-tool") ? " Use the probe tool." : ""}`, every: 2, holds,
})
const reminder = (state: "on" | "still" | "off", body: string) =>
  ({ kind: "user", origin: "system", framing: "turn-context", content: `<system-reminder mode="probe-mode" state="${state}">\n${body}\n</system-reminder>` }) satisfies ConversationMessage
const person = (text: string): ConversationMessage => ({ kind: "user", content: text, origin: "human" })
const reply: ConversationMessage = { kind: "assistant", content: [{ type: "text", text: "done" }] }
const said = (messages: readonly ConversationMessage[], holds: boolean, wording?: string, tools: readonly string[] = []) =>
  turnReminders(messages, [mode(holds, wording)], (term) => tools.includes(term)).map((message) => message.content)

describe("turnReminders", () => {
  it("states a mode on the first person turn while it holds, and again only after its interval", () => {
    expect(said([person("audit this")], true)).toEqual([reminder("on", "Mode is on.").content])
    const stated = [person("audit this"), reminder("on", "Mode is on."), reply]
    expect(said([...stated, person("next")], true)).toEqual([])
    expect(said([...stated, person("next"), reply, person("again")], true)).toEqual([])
    expect(said([...stated, person("next"), reply, person("again"), reply, person("third")], true)).toEqual([reminder("still", "Mode is still on.").content])
  })

  it("adds nothing after a tool round or a system message, so a retry does not repeat a reminder", () => {
    const toolRound: ConversationMessage = { kind: "toolResult", toolUseId: "t1", content: [{ type: "text", text: "ok" }] }
    expect(said([person("audit this"), reminder("on", "Mode is on."), toolRound], true)).toEqual([])
    expect(said([person("audit this"), reminder("on", "Mode is on.")], true)).toEqual([])
  })

  it("states off once with the current tools and announces the mode again when it returns", () => {
    const stated = [person("audit this"), reminder("on", "Mode is on."), reply, person("turn it off")]
    expect(said(stated, false)).toEqual([reminder("off", "Mode is off.").content])
    expect(said(stated, false, "Mode", ["probe-tool"])).toEqual([reminder("off", "Mode is off. Use the probe tool.").content])
    const ended = [...stated, reminder("off", "Mode is off."), reply, person("next")]
    expect(said(ended, false)).toEqual([])
    expect(said(ended, true)).toEqual([reminder("on", "Mode is on.").content])
    expect(said([person("hello")], false)).toEqual([])
  })

  it("states a mode again when only an unlabeled entry holds its marker: a statement that v0.1.7 wrote, or a task that copies one", () => {
    const unlabeled: ConversationMessage = { kind: "user", origin: "system", content: reminder("on", "Mode is on.").content }
    expect<readonly ConversationMessage[]>(turnReminders([person("audit this"), unlabeled, reply, person("next")], [mode(true)], () => false)).toEqual([reminder("on", "Mode is on.")])
  })

  it("recognizes its earlier statements after the wording changes", () => {
    const marked = [person("audit this"), reminder("on", "Mode is on."), reply, person("next")]
    expect(said(marked, true, "Reworded mode")).toEqual([])
    expect(said(marked, false, "Reworded mode")).toEqual([reminder("off", "Reworded mode is off.").content])
  })
})
