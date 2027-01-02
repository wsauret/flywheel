import { describe, expect, it } from "bun:test"
import { spinnerPattern } from "../../../../../helpers/tui-render.js"
import { RGBA } from "@opentui/core"
import type { ModuleComposerStatus, ModuleRowAction } from "../../../../../../src/protocol/protocol-module.js"
import type { ReviewTotals } from "../../../../../../src/protocol/modules/review/index.js"
import { moduleDomainReader } from "../../../../../../src/protocol/client/modules/module-domain.js"
import { defineProtocolModule } from "../../../../../../src/protocol/protocol-module.js"
import { moduleComposerStatus } from "../../../../../../src/protocol/modules.js"
import { computeComposerBorderLayout } from "../../../../../../src/tui/components/composer/frame/composer-border-layout.js"
import { buildStatus, initialAnimationState, statusLineParts } from "../../../../../../src/tui/components/activity/spinner-status-animation.js"
import type { SpinnerStatus } from "../../../../../../src/tui/components/activity/spinner-status-model.js"
import { noticeSpinnerStatus } from "../../../../../../src/tui/components/activity/spinner-status-notice.js"
import { capacityWaitNotice } from "../../../../../../src/orchestration/session/control/capacity-wait.js"
import type { SessionNotice } from "../../../../../../src/infra/substrate/events/session-notice.js"
import type { KeyHintSpec } from "../../../../../../src/tui/components/composer/frame/key-hint-row-state.js"
import { offeredSessionControls } from "../../../../../../src/protocol/client/work/session-controls.js"
import { contrastRatio } from "../../../../../../src/protocol/settings/color-contrast.js"
import { baseInput, primary, resolvedTheme, renderPromptLabelsFrame, renderStatusFrame, sameColor, spanColor } from "./prompt-border-fixtures.js"

describe("computeComposerBorderLayout", () => {
  it("renders a synthetic registered composer contribution with styled parts and no phantom click target", async () => {
    const module = defineProtocolModule({ id: "development", domains: [], composer: { status: () => [
      { parts: [{ text: "Peer ready" }, { text: "verified", tone: "success" as const }] },
    ] } })
    const labels = moduleComposerStatus(() => undefined, undefined, [module])
    let actions = 0
    const result = await renderPromptLabelsFrame({ theme: resolvedTheme, modelLabel: "model-x", hints: [], composerStatus: labels, onModuleAction: () => { actions++ } })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Peer ready verified ── model-x")
      expect(sameColor(spanColor(result.captureSpans(), "Peer ready")!, resolvedTheme.textMuted)).toBe(true)
      expect(sameColor(spanColor(result.captureSpans(), "verified")!, resolvedTheme.success)).toBe(true)
      const line = result.captureCharFrame().split("\n")[0]!
      await result.mockMouse.click(line.indexOf("Peer ready"), 0)
      expect(actions).toBe(0)
      expect(moduleComposerStatus(() => undefined, [], [module])).toEqual([])
    } finally { result.renderer.destroy() }
  })

  it("shows the size of the changes left of the model in the diff colors, opens Review on a click, and drops the whole label without room", async () => {
    const labels = (totals: ReviewTotals | null) => moduleComposerStatus(moduleDomainReader(domain => domain.domain === "review_totals" ? { totals } : undefined), ["review"])
    const shown = labels({ files: 3, additions: 42, deletions: 7 })
    const actions: ModuleRowAction[] = []
    const result = await renderPromptLabelsFrame({ theme: resolvedTheme, modelLabel: "model-x", hints: [], composerStatus: shown, onModuleAction: action => { actions.push(action) } })
    try {
      await result.renderOnce()
      const line = result.captureCharFrame().split("\n")[0]!
      expect(line).toContain(" review +42 −7 ── model-x ")
      const spans = result.captureSpans()
      for (const [text, color] of [["review", resolvedTheme.textMuted], ["+42", resolvedTheme.success], ["−7", resolvedTheme.error]] as const) {
        expect(sameColor(spanColor(spans, text)!, color)).toBe(true)
      }
      for (const text of ["review", "−7"]) await result.mockMouse.click(line.indexOf(text), 0)
      expect(actions).toEqual([{ kind: "surface", id: "review" }, { kind: "surface", id: "review" }])
    } finally { result.renderer.destroy() }
    // 5 margin + 13 model + 4 separator + 13 label = 35 columns exactly.
    expect(computeComposerBorderLayout({ ...baseInput, terminalWidth: 35, composerStatus: shown }).composerStatus).toEqual(shown)
    expect(computeComposerBorderLayout({ ...baseInput, terminalWidth: 34, composerStatus: shown })).toMatchObject({ composerStatus: [], modelLabel: "claude-opus-4" })
    const text = (totals: ReviewTotals | null) => labels(totals).map(({ parts }) => parts.map(part => part.text).join(" "))
    expect(text({ files: 1, additions: 0, deletions: 4 })).toEqual(["review −4"])
    expect(text({ files: 2, additions: 0, deletions: 0 })).toEqual(["review 2 files"])
    expect(text({ files: 0, additions: 0, deletions: 0 })).toEqual([])
    expect(text(null)).toEqual([])
  })

  it("dismisses the update from its own prompt-border target beside a module label and the model", async () => {
    let dismissals = 0
    const result = await renderPromptLabelsFrame({
      theme: resolvedTheme, width: 100, modelLabel: "model-x", hints: [],
      update: { label: "✓ Update installed · Restart to update ×", tone: "success" }, composerStatus: [{ parts: [{ text: "peer control" }, { text: "✓", tone: "success" }], action: { kind: "surface", id: "synthetic-details" } }],
      onDismissUpdate: () => { dismissals++ },
    })
    try {
      await result.renderOnce()
      const line = result.captureCharFrame().split("\n")[0]!
      expect(line).toContain("✓ Update installed · Restart to update × ── peer control ✓ ── model-x")
      await result.mockMouse.click(line.indexOf("model-x"), 0)
      expect(dismissals).toBe(0)
      await result.mockMouse.click(line.indexOf("Update installed"), 0)
      expect(dismissals).toBe(1)
    } finally { result.renderer.destroy() }
  })

  it("keeps model and shortcut labels readable when decorative borders have low contrast", async () => {
    const theme = {
      ...resolvedTheme,
      border: resolvedTheme.background,
    }

    const result = await renderPromptLabelsFrame({
      theme,
      width: 80,
      modelLabel: "claude-opus-4",
      update: { label: "✓ Update installed · Restart to update ×", tone: "success" },
      hints: [
        { key: "esc", label: "cancel" },
        { key: "ctrl+s", label: "sessions" },
      ],
    })

    try {
      await result.renderOnce()
      const spans = result.captureSpans()
      expect(sameColor(spanColor(spans, "✓ Update installed · Restart to update ×")!, theme.success)).toBe(true)
      for (const label of ["claude-opus-4", "esc", "cancel", "ctrl+s", "sessions"]) {
        const foreground = spanColor(spans, label)
        if (!foreground) throw new Error(`Missing prompt label: ${label}`)
        expect(contrastRatio(foreground, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(sameColor(foreground, theme.textMuted)).toBe(true)
      }
    } finally {
      result.renderer.destroy()
    }
  })
  it("opens the module and active-model controls once and shows subtle hover chrome", async () => {
    let moduleOpens = 0
    let modelOpens = 0
    let parentFocuses = 0
    const result = await renderPromptLabelsFrame({
      theme: resolvedTheme,
      modelLabel: "claude-opus-4",
      composerStatus: [{ parts: [{ text: "peer control" }, { text: "✓", tone: "success" }], action: { kind: "surface", id: "synthetic-details" } }],
      hints: [],
      onModuleAction: (action) => { expect(action).toEqual({ kind: "surface", id: "synthetic-details" }); moduleOpens++ },
      onOpenModel: () => { modelOpens++ },
      onMouseDown: () => { parentFocuses++ },
    })
    try {
      await result.renderOnce()
      const line = result.captureCharFrame().split("\n")[0]!
      const moduleColumn = line.indexOf("peer control")
      const modelColumn = line.indexOf("claude-opus-4")
      expect(line).toContain(" peer control ✓ ── claude-opus-4 ")
      const originalSpans = result.captureSpans()
    expect(sameColor(spanColor(originalSpans, "peer control")!, resolvedTheme.textMuted)).toBe(true)
    expect(sameColor(spanColor(originalSpans, "✓")!, resolvedTheme.success)).toBe(true)
    expect(sameColor(spanColor(originalSpans, "claude-opus-4")!, resolvedTheme.textMuted)).toBe(true)
      await result.mockMouse.moveTo(moduleColumn, 0)
      await result.renderOnce()
      const hoveredSpans = result.captureSpans()
      expect(result.captureCharFrame().split("\n")[0]).toBe(line)
      expect(sameColor(spanColor(hoveredSpans, "peer control")!, spanColor(originalSpans, "peer control")!)).toBe(true)
      expect(sameColor(spanColor(hoveredSpans, "✓")!, spanColor(originalSpans, "✓")!)).toBe(true)
      expect(hoveredSpans.lines[0]?.spans.some((span) =>
        span.text.includes("peer control") && sameColor(span.bg, resolvedTheme.backgroundRaised)
      )).toBe(true)
      for (const column of [moduleColumn - 1, moduleColumn, moduleColumn + "peer control ✓".length - 1, moduleColumn + "peer control ✓".length]) {
        await result.mockMouse.click(column, 0)
      }
      for (const column of [modelColumn - 1, modelColumn, modelColumn + "claude-opus-4".length - 1, modelColumn + "claude-opus-4".length]) {
        await result.mockMouse.click(column, 0)
      }
      expect(moduleOpens).toBe(4)
      expect(modelOpens).toBe(4)
      expect(parentFocuses).toBe(0)

      await result.mockMouse.click(moduleColumn + "peer control ✓".length + 1, 0)
      expect(moduleOpens).toBe(4)
    } finally {
      result.renderer.destroy()
    }
  })

  it("paints the count of other waiting chats in the warning colour before the model, and opens Sessions on a click", async () => {
    const theme = { ...resolvedTheme, textMuted: RGBA.fromInts(80, 80, 80), warning: RGBA.fromInts(220, 170, 20), border: RGBA.fromInts(230, 230, 230) }
    let opens = 0
    const result = await renderPromptLabelsFrame({ theme, modelLabel: "claude-opus-4", needsYouLabel: "? 2 waiting", hints: [], onOpenSessions: () => { opens++ } })
    try {
      await result.renderOnce()
      const top = result.captureCharFrame().split("\n")[0]!
      expect(top).toContain(" ? 2 waiting ── claude-opus-4 ")
      const spans = result.captureSpans()
      expect(sameColor(spanColor(spans, "? 2 waiting")!, theme.warning)).toBe(true)
      expect(sameColor(spanColor(spans, "claude-opus-4")!, theme.textMuted)).toBe(true)
      await result.mockMouse.click(top.indexOf("? 2 waiting"), 0)
      expect(opens).toBe(1)
    } finally {
      result.renderer.destroy()
    }
  })

  it.each([false, true])("keeps Watch in place and clickable at 80 columns (active: %s)", async (agentActive) => {
    const layout = computeComposerBorderLayout({ ...baseInput, terminalWidth: 80, primaryHints: [], unreadWatchLines: 3 })
    let reveals = 0
    const result = await renderPromptLabelsFrame({
      theme: resolvedTheme, width: 80, modelLabel: "model", hints: layout.hints,
      status: buildStatus({ ...initialAnimationState(0, 0), agentActive, activity: agentActive ? "tool_executing" : null }, {
        terminalWidth: 80, compacting: false, unreadWatchLines: 3,
      }),
      onRevealWatch: () => { reveals++ },
    })
    try {
      await result.renderOnce()
      const line = result.captureCharFrame().split("\n")[2]!
      expect(line).toContain("Watch · 3 new lines")
      expect(line.indexOf("Watch")).toBe(19)
      expect(line).toContain(agentActive ? "Executing" : "◌ Idle")
      await result.mockMouse.click(line.indexOf("new lines"), 2)
      expect(reveals).toBe(1)
    } finally { result.renderer.destroy() }
  })

  it("retains bottom hint and watch labels through hover and routes each control once", async () => {
    const counts = { sessions: 0, resume: 0, new: 0, close: 0, switch: 0, watch: 0, parent: 0 }
    const status: SpinnerStatus = {
      verb: "Executing ",
      segments: [{ text: "Watch · 2 new lines", colored: false, action: "watch" }],
      colorMode: "normal",
      indicator: "spinner",
      intensity: 0,
    }
    const hints: KeyHintSpec[] = [
      { key: "ctrl+r", label: "resume" },
      { key: "ctrl+n", label: "new" },
      { key: "ctrl+w", label: "close tab" },
      { key: "tab", label: "switch" },
      { key: "ctrl+s", label: "sessions" },
    ]
    const result = await renderPromptLabelsFrame({
      theme: resolvedTheme,
      width: 140,
      modelLabel: "model-x",
      hints,
      status,
      onOpenSessions: () => { counts.sessions++ },
      onNew: () => { counts.new++ },
      onClose: () => { counts.close++ },
      onNextTab: () => { counts.switch++ },
      onRevealWatch: () => { counts.watch++ },
      onResume: () => { counts.resume++ },
      onMouseDown: () => { counts.parent++ },
    })
    try {
      await result.renderOnce()
      const original = result.captureCharFrame().split("\n")[2]!
      expect(original).toContain(" Executing ─── Watch · 2 new lines ")
      expect(original).toContain("ctrl+r resume ── ctrl+n new ── ctrl+w close tab ── tab switch ── ctrl+s sessions")
      const originalSpans = result.captureSpans()
      const watchColumn = original.indexOf("Watch · 2 new lines")
      await result.mockMouse.moveTo(watchColumn, 2)
      await result.renderOnce()
      expect(result.captureCharFrame().split("\n")[2]).toBe(original)
      expect(sameColor(
        spanColor(result.captureSpans(), "Watch · 2 new lines")!,
        spanColor(originalSpans, "Watch · 2 new lines")!,
      )).toBe(true)

      const targets = [
        ["ctrl+r resume", "resume"],
        ["ctrl+n new", "new"],
        ["ctrl+w close tab", "close"],
        ["tab switch", "switch"],
        ["ctrl+s sessions", "sessions"],
        ["Watch · 2 new lines", "watch"],
      ] as const
      for (const [text, action] of targets) {
        const column = original.indexOf(text)
        expect(column).toBeGreaterThan(-1)
        await result.mockMouse.click(column, 2)
        expect(counts[action]).toBe(1)
      }
      expect(counts.parent).toBe(0)

      const newColumn = original.indexOf("ctrl+n new")
      await result.mockMouse.click(newColumn - 2, 2)
      expect(counts.new).toBe(1)
    } finally {
      result.renderer.destroy()
    }
  })

  it("measures every part of a module label when deciding whether it fits", () => {
    const chip: ModuleComposerStatus = { parts: [{ text: "peer control" }, { text: "✓", tone: "success" }] }
    // 5 margin + 13 model + 4 separator + 14 label = 36 columns exactly.
    expect(computeComposerBorderLayout({ ...baseInput, terminalWidth: 36, composerStatus: [chip] }).composerStatus).toEqual([chip])
    expect(computeComposerBorderLayout({ ...baseInput, terminalWidth: 35, composerStatus: [chip] }).composerStatus).toEqual([])
  })

  it("renders prompt-border status without footer parentheses or ellipses", async () => {

    const text = RGBA.fromInts(240, 240, 240)
    const textSubtle = RGBA.fromInts(160, 160, 160)
    const color = RGBA.fromInts(200, 200, 200)
    const theme = {
      ...resolvedTheme,
      background: RGBA.fromInts(0, 0, 0),
      text,
      textSubtle,
      textMuted: color,
      warning: color,
      error: color,
      border: color,
    }
    const status: SpinnerStatus = {
      verb: "Thinking  ",
      segments: [{ text: "↓ 26 tokens", colored: false }],
      colorMode: "normal",
      indicator: "spinner",
      intensity: 0,
    }

    const result = await renderStatusFrame({ theme, status, maxWidth: 34 })

    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toMatch(new RegExp(`${spinnerPattern.source} Thinking ──── ↓ 26 tokens `))
      expect(frame).not.toContain("Thinking…")
      expect(frame).not.toContain("(")
      expect(frame).not.toContain(")")
      const spans = result.captureSpans()
      expect(sameColor(spanColor(spans, "Thinking")!, text)).toBe(true)
      expect(sameColor(spanColor(spans, "↓ 26 tokens")!, textSubtle)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders a capacity wait as a wait, whose details the notice above the prompt states, and a fault retry as a counted retry", async () => {
    const warning = RGBA.fromInts(230, 180, 40)
    const textSubtle = RGBA.fromInts(160, 160, 160)
    const theme = { ...resolvedTheme, background: RGBA.fromInts(0, 0, 0), text: RGBA.fromInts(240, 240, 240), textSubtle, textMuted: textSubtle, warning, error: warning, border: textSubtle }
    const now = new Date(2026, 9, 28, 23, 0).getTime()
    const wait = capacityWaitNotice({ sessionId: "chat-1", agentName: "Chat", own: true, atMs: new Date(2026, 9, 29, 2, 0).getTime(), now })
    const fault: SessionNotice = { id: "fault", scope: "fault", presentation: "provider.reconnect_progress", severity: "warning", title: "Recovering from a provider fault", message: "", startedAt: now, updatedAt: now, retry: { count: 2, nextAttemptAt: now + 4_000 } }

    const waiting = await renderStatusFrame({ theme, status: noticeSpinnerStatus(wait, 120, now), maxWidth: 120 })
    try {
      await waiting.renderOnce()
      const frame = waiting.captureCharFrame()
      expect(frame).toMatch(/ Waiting ─+/)
      expect(frame).not.toContain("Waiting for model capacity")
      expect(frame).not.toContain("Retrying")
      expect(frame).not.toContain("retry")
      // A wait is no stall, so it keeps the neutral color (PI-INTERACTION-066).
      expect(sameColor(spanColor(waiting.captureSpans(), "Waiting ")!, theme.text)).toBe(true)
    } finally {
      waiting.renderer.destroy()
    }

    const retrying = await renderStatusFrame({ theme, status: noticeSpinnerStatus(fault, 120, now), maxWidth: 120 })
    try {
      await retrying.renderOnce()
      expect(retrying.captureCharFrame()).toMatch(/ Retrying ─+ Recovering from a provider fault ── retry 2 ── 4s /)
    } finally {
      retrying.renderer.destroy()
    }
  })

  it("keeps the retry count and timeout reason after backoff without a stale countdown", async () => {
    const notice: SessionNotice = {
      id: "retry", scope: "provider", presentation: "provider.reconnect_progress", severity: "warning",
      title: "Reconnecting to model provider", message: "Flywheel timeout: 300s without output (gpt-5.4)",
      startedAt: 100, updatedAt: 100, retry: { count: 2, maxRetries: 3, delayMs: 1000, nextAttemptAt: 1100 },
    }
    const status = noticeSpinnerStatus(notice, 80, 1100)
    expect(status.segments).toMatchObject([{ text: "retry 2/3", colored: false }, { text: notice.message, colored: true }])
    const frame = await renderStatusFrame({ theme: resolvedTheme, status, maxWidth: 80 })
    try {
      await frame.renderOnce()
      expect(frame.captureCharFrame()).toContain("retry 2/3 ── Flywheel timeout: 300s without output (gpt-5.4)")
    } finally {
      frame.renderer.destroy()
    }
    const busy = noticeSpinnerStatus({ ...notice, message: `HTTP 503, ${"busy ".repeat(50)}` }, 80, 1200)
    const narrow = await renderStatusFrame({ theme: resolvedTheme, status: busy, maxWidth: 50 })
    try {
      await narrow.renderOnce()
      expect(narrow.captureCharFrame()).toMatch(/retry 2\/3 ── HTTP 503, busy.*…/)
    } finally {
      narrow.renderer.destroy()
    }
  })

  it("uses border separators between plain and colored segments", () => {
    const parts = statusLineParts({
      verb: "Thinking",
      segments: [
        { text: "↓ 1.0k tokens", colored: false },
        { text: "retry 2", colored: true },
      ],
      colorMode: "normal",
      indicator: "spinner",
      intensity: 0,
    })
    const tokenIndex = parts.findIndex((part) => part.text.includes("tokens"))

    expect(tokenIndex).toBeGreaterThan(-1)
    expect(parts[tokenIndex + 1]).toEqual({ text: "──", tone: "border" })
    expect(parts[tokenIndex + 2]).toEqual({ text: " retry 2 ", tone: "status" })
  })

  it("renders static circle for Waiting status", async () => {

    const color = RGBA.fromInts(200, 200, 200)
    const theme = {
      ...resolvedTheme,
      background: RGBA.fromInts(0, 0, 0),
      text: color,
      textSubtle: color,
      textMuted: color,
      warning: color,
      error: color,
      border: color,
    }
    const status: SpinnerStatus = {
      verb: "Waiting",
      segments: [],
      colorMode: "normal",
      indicator: "circle",
      intensity: 0,
    }

    const result = await renderStatusFrame({ theme, status, maxWidth: 20 })

    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("◌ Waiting")
      expect(frame).not.toMatch(spinnerPattern)
      expect(frame).toContain(" Waiting ───")
    } finally {
      result.renderer.destroy()
    }
  })

  it("leaves the resting border clear", async () => {
    const result = await renderStatusFrame({ theme: resolvedTheme, status: null, maxWidth: 20 })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toMatch(/Idle|◌/)
      expect(sameColor(spanColor(result.captureSpans(), "──────")!, resolvedTheme.border)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("drops the new/close tab verbs after Tab switch and before sessions", () => {
    const tighter = computeComposerBorderLayout({ ...baseInput, terminalWidth: 51 })
    expect(tighter.hints.map((h) => h.label)).toEqual(["cancel", "sessions"])
  })

  it("drops Switch but keeps the full Close tab label clickable", async () => {
    const fits = computeComposerBorderLayout({ ...baseInput, primaryHints: [], terminalWidth: 85 })
    expect(fits.hints.map((h) => h.label)).toEqual(["new", "close tab", "switch", "sessions"])
    expect(fits.sessionsClickHint).toBe(fits.hints.at(-1)!)
    const narrower = computeComposerBorderLayout({ ...baseInput, primaryHints: [], terminalWidth: 84 })
    expect(narrower.hints.map((h) => h.label)).toEqual(["new", "close tab", "sessions"])
    let closes = 0
    const result = await renderPromptLabelsFrame({
      theme: resolvedTheme, width: 84, modelLabel: "model", hints: narrower.hints,
      onClose: () => { closes++ },
    })
    try {
      await result.renderOnce()
      const line = result.captureCharFrame().split("\n")[2]!
      expect(line).toContain("ctrl+n new ── ctrl+w close tab ── ctrl+s sessions")
      await result.mockMouse.click(line.indexOf("close"), 2)
      expect(closes).toBe(1)
    } finally { result.renderer.destroy() }
  })

  it("puts the command count between the agents and the model, with its own press and the same hover", async () => {
    const clicks: string[] = []
    const agents = { working: 3, label: "3 working" }
    const { commandsLabel } = computeComposerBorderLayout({ ...baseInput, terminalWidth: 80, agents, runningCommands: 2 })
    const result = await renderPromptLabelsFrame({
      theme: resolvedTheme, width: 80, modelLabel: "model-x", hints: [], agents, commandsLabel: commandsLabel!,
      onOpenAgents: () => clicks.push("agents"), onOpenBackground: () => clicks.push("commands"),
    })
    try {
      await result.renderOnce()
      const line = result.captureCharFrame().split("\n")[0]!
      expect(line).toContain(" ● 3 working ── 2 commands ── model-x ")
      for (const label of ["3 working", "2 commands"]) {
        await result.mockMouse.moveTo(line.indexOf(label), 0)
        await result.renderOnce()
        expect(result.captureCharFrame().split("\n")[0]).toBe(line)
        expect(result.captureSpans().lines[0]?.spans.some((span) => span.text.includes(label) && sameColor(span.bg, resolvedTheme.backgroundRaised))).toBe(true)
        await result.mockMouse.click(line.indexOf(label), 0)
      }
      expect(clicks).toEqual(["agents", "commands"])
    } finally { result.renderer.destroy() }
  })

  it("counts commands in the singular and plural, and only while one runs", () => {
    const label = (runningCommands: number) => computeComposerBorderLayout({ ...baseInput, terminalWidth: 80, runningCommands }).commandsLabel
    expect([0, 1, 2].map(label)).toEqual([undefined, "1 command", "2 commands"])
  })

  it("gives width to the agents, then the commands, then the update and the model", () => {
    const labels = (terminalWidth: number) => {
      const layout = computeComposerBorderLayout({
        ...baseInput, terminalWidth, agents: { working: 3, label: "3 working" }, runningCommands: 2, update: { label: "update ×", tone: "error" },
      })
      return [layout.agents?.label, layout.commandsLabel, layout.update?.label, layout.modelLabel]
    }
    // 5 margin, 11 agents, then 4 separator columns with each of 10 commands, 8 update and 13 model.
    expect(labels(59)).toEqual(["3 working", "2 commands", "update ×", "claude-opus-4"])
    expect(labels(58)).toEqual(["3 working", "2 commands", "update ×", undefined])
    expect(labels(41)).toEqual(["3 working", "2 commands", undefined, undefined])
    expect(labels(27)).toEqual(["3 working", undefined, undefined, undefined])
  })

  it("keeps the status word beside the hints of two tabs", async () => {
    const statuses = [
      buildStatus({ ...initialAnimationState(0, 0), agentActive: true, activity: "tool_executing" }, { terminalWidth: 80, compacting: false }),
      buildStatus(initialAnimationState(0, 0), { terminalWidth: 80, compacting: true }),
      buildStatus({ ...initialAnimationState(0, 0), connectionState: "down" }, { terminalWidth: 80, compacting: false }),
    ]
    for (const width of [40, 57, 70, 80, 85]) {
      const { hints } = computeComposerBorderLayout({ ...baseInput, primaryHints: [], activeSessionCount: 2, terminalWidth: width })
      expect(hints.length).toBeGreaterThan(0)
      for (const [index, word] of ["Executing", "Compacting", "Disconnected"].entries()) {
        const result = await renderPromptLabelsFrame({ theme: resolvedTheme, width, modelLabel: "model", hints, status: statuses[index]! })
        try {
          await result.renderOnce()
          const line = result.captureCharFrame().split("\n")[2]!
          expect(line).toMatch(new RegExp(`${spinnerPattern.source} ${word} `))
          expect(line).toContain("ctrl+s sessions")
        } finally { result.renderer.destroy() }
      }
    }
  })

  it("drops sessions before primary hints without dropping the top-right model", () => {
    const result = computeComposerBorderLayout({ ...baseInput, terminalWidth: 40 })
    expect(result.modelLabel).toBe("claude-opus-4")
    expect(result.hints).toEqual(primary)
    expect(result.sessionsClickHint).toBeNull()
  })

  it("keeps an update alert and drops the model first when top-border width is tight", () => {
    const wide = computeComposerBorderLayout({ ...baseInput, terminalWidth: 62, update: { label: "✓ Update installed · Restart to update ×", tone: "success" } })
    expect(wide.update?.label).toBe("✓ Update installed · Restart to update ×")
    expect(wide.modelLabel).toBe("claude-opus-4")

    const tight = computeComposerBorderLayout({ ...baseInput, terminalWidth: 61, update: { label: "✓ Update installed · Restart to update ×", tone: "success" } })
    expect(tight.update?.label).toBe("✓ Update installed · Restart to update ×")
    expect(tight.modelLabel).toBeUndefined()

    const result = computeComposerBorderLayout({ ...baseInput, terminalWidth: 44, update: { label: "✓ Update installed · Restart to update ×", tone: "success" } })
    expect(result.update).toBeUndefined()
    expect(result.modelLabel).toBeUndefined()
  })

  it("drops the model only when it cannot fit in the top-right border", () => {
    const result = computeComposerBorderLayout({ ...baseInput, terminalWidth: 10 })
    expect(result.modelLabel).toBeUndefined()
  })

  describe("ctrl+r resume hint", () => {
    const resumeHint: KeyHintSpec = { key: "ctrl+r", label: "resume" }
    const interrupted = { id: "chat-1", kind: "chat" as const, admittedActions: ["chat.interrupt" as const, "chat.resume" as const] }
    // The shell's rule: the hint exists only while the foreground session offers Resume.
    const hintFor = (row: typeof interrupted | null, running: boolean) => offeredSessionControls(row, running).primary === "resume" ? resumeHint : undefined

    it("appears only while the foreground row admits Resume and no turn runs", () => {
      const shown = computeComposerBorderLayout({ ...baseInput, terminalWidth: 200, resumeHint: hintFor(interrupted, false) })
      expect(shown.hints.map((h) => h.label)).toEqual(["cancel", "resume", "new", "close tab", "switch", "sessions"])

      for (const resumeHintInput of [
        hintFor(interrupted, true),
        hintFor({ ...interrupted, admittedActions: ["chat.interrupt"] }, false),
        hintFor(null, false),
      ]) {
        const hidden = computeComposerBorderLayout({ ...baseInput, terminalWidth: 200, resumeHint: resumeHintInput })
        expect(hidden.hints.some((h) => h.label === "resume")).toBe(false)
      }
    })

    it("hides with the other global hints while a question or work command owns the prompt", () => {
      const result = computeComposerBorderLayout({ ...baseInput, terminalWidth: 200, showGlobalHints: false, resumeHint })
      expect(result.hints.map((h) => h.label)).toEqual(["cancel", "sessions"])
      expect(result.sessionsClickHint).toEqual({ key: "ctrl+s", label: "sessions" })
    })

    it("outlives Tab switch, the tab verbs, and sessions under width pressure, and yields before primary hints", () => {
      const labels = (terminalWidth: number) => computeComposerBorderLayout({ ...baseInput, terminalWidth, resumeHint }).hints.map((h) => h.label)
      expect(labels(102)).toEqual(["cancel", "resume", "new", "close tab", "sessions"])
      expect(labels(68)).toEqual(["cancel", "resume", "sessions"])
      expect(labels(49)).toEqual(["cancel", "resume"])
      expect(labels(40)).toEqual(["cancel"])
    })
  })

  it("omits Tab switch when fewer than 2 active sessions", () => {
    const result = computeComposerBorderLayout({ ...baseInput, terminalWidth: 200, activeSessionCount: 1 })
    expect(result.hints.map((h) => h.label)).toEqual(["cancel", "new", "close tab", "sessions"])
  })
})
