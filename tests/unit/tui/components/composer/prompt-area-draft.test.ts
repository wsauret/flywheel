import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { createMemo, createRoot, createSignal } from "solid-js"
import { TextareaRenderable } from "@opentui/core"
import { processStatus, statusView } from "../../../../helpers/runtime-views.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import type { ChatInputLike } from "../../../../../src/infra/substrate/events/chat-input.js"
import type { QuestionBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import type { ComposerHandle, ComposerProps } from "../../../../../src/tui/components/composer/composer-types.js"
import { createComposerPopupKeySlot } from "../../../../../src/tui/components/composer/suggestions/create-composer-popup-key-slot.js"
import { targetId, type ForegroundTarget } from "../../../../../src/tui/terminal/terminal-places.js"
import { createSessionCreator } from "../../../../../src/tui/hooks/sessions/create-session-creator.js"
import { createTabState } from "../../../../../src/tui/hooks/create-tabs.js"
import { idleSpinnerSource, mountPrompt, typeAsHuman } from "./prompt-area-fixture.js"
import { resolvedTheme, spanColor } from "./frame/prompt-border-fixtures.js"
import { chat, frontMoves, onePlace, PROJECT, terminalTabs } from "../../../../helpers/terminal-places.js"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe("Composer draft loading", () => {
  it("keeps shell input in the live editor, and Escape leaves only the command for chat", async () => {
    const draftCache = createDraftCache()
    const [foregroundId, switchTo] = createSignal("first")
    const [agentCwd, move] = createSignal("/work/store")
    const slot = createComposerPopupKeySlot()
    const sent: string[] = []
    const agentState = () => "active" as const
    const result = await mountPrompt({
      draftCache, foregroundId, agentState, width: 40, promptPopupKeySlot: slot, kittyKeyboard: true,
      spinnerSource: idleSpinnerSource({ agentState, status: () => ({ ...statusView("generating"), ...processStatus({ managed: ["still-running"] }) }) }),
      projectShell: () => ({ shell: "Bash", projectRoot: "/work/store", agentCwd: agentCwd(), run: async () => { throw new Error("unexpected launch") } }),
      onSubmit: input => { sent.push(input.text); return true },
    })
    try {
      await result.renderOnce()
      await result.mockInput.pasteBracketedText("! git status --short")
      await result.flush()
      expect(result.captureCharFrame()).toContain("Bash · Run in /work/store")
      expect(spanColor(result.captureSpans(), "Bash")?.equals(resolvedTheme.accent)).toBe(true)
      expect(result.captureCharFrame()).not.toContain("Agent in")
      move("/work/store/.worktrees/feature/cart")
      switchTo("second")
      await result.flush()
      expect(result.captureCharFrame()).not.toContain("Run in")
      switchTo("first")
      await result.flush()
      const frame = result.captureCharFrame()
      expect(frame).toContain("! git status --short")
      expect(frame).toMatch(/Agent in .*cart/)
      expect(frame).toContain("GPT-6.3 · high")
      expect(frame).toContain("Generating")
      expect(frame).toContain("enter run ── esc back")
      expect(slot.input({ name: "escape" })).toBe(true)
      result.mockInput.pressEscape()
      await result.flush()
      expect(slot.input({ name: "escape" })).toBe(false)
      expect(result.captureCharFrame()).not.toContain("Run in")
      expect(draftCache.get("first").text).toBe("git status --short")
      result.mockInput.pressEnter()
      expect(sent).toEqual(["git status --short"])
    } finally { result.renderer.destroy() }
  })

  it("runs only a visible command on Enter, preserving exact spacing, refusals and other tabs", async () => {
    const draftCache = createDraftCache()
    const [foregroundId, switchTo] = createSignal("first")
    const request = deferred<string | undefined>()
    const runs: string[] = []
    const sent: string[] = []
    const warnings: string[] = []
    const result = await mountPrompt({
      draftCache, foregroundId, warn: message => warnings.push(message),
      projectShell: () => ({ shell: "PowerShell", projectRoot: "D:\\shop", agentCwd: null,
        run: async command => { runs.push(command); return runs.length === 1 ? undefined : request.promise } }),
      onSubmit: input => { sent.push(input.text); return true },
    })
    try {
      await result.renderOnce()
      const ordinary = ["!!", "!pwd", "![alt](photo)", " ! pwd"]
      for (const text of ordinary) {
        await result.mockInput.pasteBracketedText(text)
        result.mockInput.pressEnter()
      }
      const command = "  echo 'one  two'  "
      await result.mockInput.pasteBracketedText(`! ${command}`)
      await result.flush()
      expect(result.captureCharFrame()).toContain("PowerShell · Run in D:\\shop")
      const editor = result.renderer.currentFocusedRenderable
      if (!(editor instanceof TextareaRenderable)) throw new TypeError("Expected a focused command editor")
      editor.submit()
      expect(runs).toEqual([])
      expect(sent).toEqual(ordinary)
      const hints = result.captureCharFrame().split("\n")
      const run = hints.findIndex(line => line.includes("enter run"))
      await result.mockMouse.click(hints[run]?.indexOf("run") ?? -1, run)
      await result.flush()
      expect(draftCache.get("first").text).toBe(`! ${command}`)
      result.mockInput.pressEnter()
      switchTo("next")
      await result.mockInput.pasteBracketedText("next message")
      request.resolve("first")
      await result.flush()
      expect(draftCache.hasDraft("first")).toBe(false)
      expect(draftCache.get("next").text).toBe("next message")
      const invalid = ["! ", "! pwd\nls", `! ${"echo hidden; ".repeat(30)}`]
      for (const [i, text] of invalid.entries()) {
        switchTo(`invalid${i}`)
        await result.mockInput.pasteBracketedText(text)
        result.mockInput.pressEnter()
        expect(draftCache.hasDraft(`invalid${i}`)).toBe(true)
      }
      expect(warnings).toHaveLength(invalid.length)
      expect(runs).toEqual([command, command])
      expect(sent).toEqual(ordinary)
      editor.clear()
      await result.mockInput.pasteBracketedText("! echo ")
      const refused = path.join(os.tmpdir(), "no-image-for-shell-command.png")
      await result.mockInput.pasteBracketedText(refused)
      await result.flush()
      expect(draftCache.get(foregroundId()).text).toBe(`! echo ${refused}`)
      result.mockInput.pressEnter()
      expect(runs).toEqual([command, command])
      expect(warnings.at(-1)).toContain("Edit")
    } finally { result.renderer.destroy() }
  })

  it("blocks mixed drafts and preserves attachments and folded text when Escape removes the prefix", async () => {
    const draftCache = createDraftCache()
    const attachment = { marker: "[Image #1]", mediaType: "image/png", data: "aW1n" }
    const content = "a very long pasted message".repeat(10)
    const marker = "[Pasted ~4 lines]"
    const start = "! echo ".length
    draftCache.set("tab", { text: `! echo ${marker} ${attachment.marker}`, attachments: [attachment],
      pastes: [{ start, end: start + marker.length, text: content }] })
    const sent: ChatInputLike[] = []
    const warnings: string[] = []
    const result = await mountPrompt({
      draftCache, foregroundId: () => "tab", kittyKeyboard: true,
      projectShell: () => ({ shell: "Bash", projectRoot: "/work", agentCwd: null, run: async () => { throw new Error("Unexpected launch") } }),
      warn: message => warnings.push(message),
      onSubmit: input => { sent.push(input); return true },
    })
    try {
      await result.flush()
      result.mockInput.pressEnter()
      expect(warnings).toHaveLength(1)
      expect(sent).toEqual([])
      result.mockInput.pressEscape()
      result.mockInput.pressEnter()
      expect(sent).toEqual([{ text: `echo ${content} ${attachment.marker}`, attachments: [attachment] }])
    } finally { result.renderer.destroy() }
  })

  it.each([
    ["/code-revew", "enter", "/code-review "],
    ["/pair", "enter", "/fly.raindrop-audit "],
    ["/settings", "enter", "/settings "],
    ["/code", "enter", "/code"],
    ["/zzzzqq", "enter", "/zzzzqq"],
    ["/set", "tab", "/settings "],
    ["/set", "down", "/config "],
    ["/set", "up", "/config "],
    ["/set", "click", "/config "],
    ["/set", "hover", "/settings "],
    ["/set", "escape", "/set"],
    ["/set", "down-wheel", "/settings "],
    ["/set", "query-change", "/settings "],
    ["/set", "catalog-change", "/settings "],
    ["/set", "shift-enter", "/set\n"],
  ])("handles %s with %s through the visible popup selection", async (query, gesture, expected) => {
    const draftCache = createDraftCache()
    draftCache.set("chat-1", { text: query, pastes: [], attachments: [] })
    const [catalog, setCatalog] = createSignal<ComposerProps["slashCatalog"]>([
      { id: "settings", value: "/settings", title: "Settings", footer: "/settings" },
      { id: "config", value: "/config", title: "Settings", footer: "/config" },
      { id: "review", value: "/code-review", title: "Code Review", footer: "/code-review" },
      { id: "audit", value: "/fly.raindrop-audit", title: "Repair findings", footer: "/fly.raindrop-audit" },
    ])
    const submissions: ChatInputLike[] = []
    const promptPopupKeySlot = createComposerPopupKeySlot()
    const result = await mountPrompt({
      draftCache, foregroundId: () => "chat-1", slashCatalog: catalog, promptPopupKeySlot,
      kittyKeyboard: gesture === "shift-enter" || gesture === "escape",
      dispatchableNames: () => [...catalog().map(row => row.value.slice(1)), "code"],
      onSubmit: (input) => { submissions.push(input); return true },
    })
    try {
      await result.renderOnce()
      // /code is dispatchable but hidden, even though /code-review matches.
      const ownsPopup = query !== "/code" && query !== "/zzzzqq"
      expect(promptPopupKeySlot.input({ name: "return" })).toBe(ownsPopup)
      expect(promptPopupKeySlot.input({ name: "tab" })).toBe(ownsPopup)
      if (gesture === "tab") {
        result.mockInput.pressTab()
        expect(draftCache.get("chat-1").text).toBe("/settings ")
      }
      if (gesture === "down" || gesture === "up" || gesture === "query-change" || gesture === "catalog-change" || gesture === "down-wheel") {
        result.mockInput.pressArrow(gesture === "up" ? "up" : "down")
        expect(promptPopupKeySlot.input({ name: "return" })).toBe(true)
      }
      if (gesture === "query-change") {
        result.mockInput.pressKey("x")
        result.mockInput.pressBackspace()
        expect(promptPopupKeySlot.input({ name: "return" })).toBe(true)
      }
      if (gesture === "catalog-change") {
        setCatalog(catalog().filter(row => row.id !== "config"))
        expect(promptPopupKeySlot.input({ name: "return" })).toBe(true)
        // The highlighted command left, so this Enter only confirms its neighbour.
        result.mockInput.pressEnter()
      }
      if (gesture === "hover" || gesture === "click" || gesture === "down-wheel") {
        const lines = result.captureCharFrame().split("\n")
        const row = lines.findIndex(line => line.includes("/config"))
        expect(row).toBeGreaterThanOrEqual(0)
        const column = lines[row]!.indexOf("/config")
        if (gesture === "down-wheel") await result.mockMouse.scroll(column, row, "down")
        else await result.mockMouse.moveTo(column, row)
        expect(promptPopupKeySlot.input({ name: "return" })).toBe(true)
        if (gesture === "click") await result.mockMouse.click(column, row)
      }
      if (gesture === "escape") {
        // Escape cancels the completion: the menu closes and no dimmed
        // completion hint takes its place.
        result.mockInput.pressEscape()
        await result.renderOnce()
        expect(result.captureCharFrame()).not.toContain("/settings")
        expect(result.captureCharFrame()).not.toContain("/config")
      }
      if (gesture === "shift-enter") {
        expect(promptPopupKeySlot.input({ name: "return", shift: true })).toBe(false)
        result.mockInput.pressEnter({ shift: true })
        await result.renderOnce()
        expect(submissions).toEqual([])
        expect(draftCache.get("chat-1").text).toBe(expected)
      } else {
        if (gesture !== "click") {
          expect(submissions).toEqual([])
          result.mockInput.pressEnter()
        }
        expect(submissions).toEqual([{ text: expected }])
        expect(draftCache.hasDraft("chat-1")).toBe(false)
      }
    } finally { result.renderer.destroy() }
  })

  it("shows a dragged image marker and sends its bytes only once after Enter", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "composer-drag-"))
    const file = path.join(directory, "photo.png")
    fs.writeFileSync(file, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"))
    const draftCache = createDraftCache()
    const submissions: ChatInputLike[] = []
    const pasted = "long pasted context\n".repeat(30)
    const sent = Promise.withResolvers<void>()
    const result = await mountPrompt({
      draftCache, foregroundId: () => "chat-1",
      onSubmit: (input) => {
        // The shell refuses an empty prompt, as `handleComposerSubmit` does.
        // When the image has loaded before the first Enter, that Enter sends
        // at once, and the second Enter reaches the empty prompt it left.
        if (!input.text.trim() && !input.attachments?.length) return false
        submissions.push(input)
        if (typeof input !== "string" && input.attachments?.length) {
          sent.resolve()
        }
        return true
      },
    })
    try {
      await result.renderOnce()
      await result.mockInput.pasteBracketedText(pasted)
      await result.mockInput.pasteBracketedText(file)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("[Image #1]")
      expect(result.captureCharFrame()).not.toContain(file)
      result.mockInput.pressEnter()
      result.mockInput.pressEnter()
      await sent.promise
      await result.renderOnce()

      expect(submissions).toHaveLength(1)
      expect(submissions[0]).toMatchObject({
        text: `${pasted}[Image #1]`,
        attachments: [{ marker: "[Image #1]", mediaType: "image/png" }],
      })
      const submission = submissions[0]
      expect(typeof submission === "object" ? submission.attachments?.[0]?.data.length : 0).toBeGreaterThan(0)
      expect(draftCache.hasDraft("chat-1")).toBe(false)
    } finally {
      result.renderer.destroy()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("adopts a reused foreground session into its live edited buffer and preserves both drafts on the next edit and focus switch", async () => {
    const request = Promise.withResolvers<{ ok: true; sessionId: string }>()
    const draftCache = createDraftCache()
    let handle: ComposerHandle = { adoptDraft: draftCache.adopt, persistDraft: () => {}, appendInput: () => {}, loadsAttachment: () => false, isEmpty: () => true }
    const h = createRoot((dispose) => {
      const { places, place } = onePlace(chat("reuse"))
      const foregroundTarget = place.target
      const foregroundId = createMemo(() => { const target = foregroundTarget(); return target?.kind === "session" ? target.sessionId : undefined })
      const signals = {
        foregroundTarget, foregroundId,
        setForegroundTarget: (target: ForegroundTarget | undefined) => { if (target) place.setTarget(target) },
        setForegroundId: (sessionId: string | undefined) => { if (sessionId) place.setTarget(chat(sessionId)) },
        catalogReady: () => true,
        sessionShortTitle: () => "", statusView: () => undefined, chatMark: () => undefined, outputView: () => undefined, pendingDiscards: (): ReadonlySet<string> => new Set(),
      }
      const tabs = createTabState({ signals, sessions: () => [], place })
      tabs.openSessionTab("reuse")
      const creator = createSessionCreator({
        signals, project: PROJECT, front: frontMoves(places), ...tabs, tabs: () => terminalTabs(tabs.tabs()), draftCache, adoptDraft: (key, id) => handle.adoptDraft(key, id),
        appService: { dispatch: async () => request.promise },
        seedSessionCatalogRow: () => {}, startKnownEmptyTranscript: () => {}, showToast: () => {},
      })
      return { ...creator, signals, dispose, draftKey: () => targetId(foregroundTarget()!) }
    })
    const result = await mountPrompt({ draftCache, foregroundId: h.draftKey, ref: (value) => { handle = value } })
    try {
      await result.renderOnce()
      await typeAsHuman(result.mockInput, "destination")
      const opening = h.startChat()
      const pendingKey = h.draftKey()
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("destination")
      await typeAsHuman(result.mockInput, "incoming")
      expect(draftCache.get(pendingKey).text).toBe("incoming")
      h.signals.setForegroundId("reuse")
      await result.renderOnce()
      await typeAsHuman(result.mockInput, " edited")
      request.resolve({ ok: true, sessionId: "reuse" })
      expect(await opening).toEqual({ kind: "stale", sessionId: "reuse" })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("destination edited")
      expect(result.captureCharFrame()).toContain("incoming")
      await typeAsHuman(result.mockInput, " more")
      expect(draftCache.get("reuse").text).toBe("destination edited\n\nincoming more")
      h.signals.setForegroundId("other")
      await result.renderOnce()
      h.signals.setForegroundId("reuse")
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("incoming more")
      expect(draftCache.get("reuse").text).toBe("destination edited\n\nincoming more")
      expect(draftCache.hasDraft(pendingKey)).toBe(false)
    } finally {
      result.renderer.destroy()
      h.dispose()
    }
  })

  it.each([false, true])("keeps a newer live draft separate from a failed initial message (navigated: %s)", async (navigated) => {
    const request = Promise.withResolvers<{ ok: false; error: string }>()
    const entered = Promise.withResolvers<void>()
    const draftCache = createDraftCache()
    let handle: ComposerHandle = { adoptDraft: draftCache.adopt, persistDraft: () => {}, appendInput: () => {}, loadsAttachment: () => false, isEmpty: () => true }
    const h = createRoot((dispose) => {
      const { places, place } = onePlace()
      const foregroundTarget = place.target
      const foregroundId = createMemo(() => { const target = foregroundTarget(); return target?.kind === "session" ? target.sessionId : undefined })
      const signals = {
        foregroundTarget, foregroundId, setForegroundTarget: place.setTarget,
        setForegroundId: (sessionId: string | undefined) => place.setTarget(sessionId ? chat(sessionId) : undefined),
        catalogReady: () => true,
        sessionShortTitle: () => "", statusView: () => undefined, chatMark: () => undefined, outputView: () => undefined, pendingDiscards: (): ReadonlySet<string> => new Set(),
      }
      const tabs = createTabState({ signals, sessions: () => [], place })
      tabs.openSessionTab("other")
      draftCache.set("other", { text: "other draft", pastes: [], attachments: [] })
      const creator = createSessionCreator({
        signals, project: PROJECT, front: frontMoves(places), ...tabs, tabs: () => terminalTabs(tabs.tabs()), draftCache, adoptDraft: (key, id) => handle.adoptDraft(key, id),
        appService: { dispatch: async () => { entered.resolve(); return request.promise } },
        seedSessionCatalogRow: () => {}, startKnownEmptyTranscript: () => {}, showToast: () => {},
      })
      return { ...creator, ...tabs, signals, dispose, draftKey: () => { const target = foregroundTarget(); return target?.kind === "pending" ? target.key : target?.sessionId } }
    })
    let opening: ReturnType<typeof h.startChat> | undefined
    let submission: ChatInputLike | undefined
    const newer = "newer draft\n".repeat(30)
    const result = await mountPrompt({
      draftCache, foregroundId: h.draftKey, ref: (value) => { handle = value },
      onSubmit: (input) => {
        if (!opening) queueMicrotask(() => { opening = h.startChat(input) })
        else submission = input
        return true
      },
      onRecallLocal: () => { const input = h.recallFailedChat(); return input ? { kind: "input", input } : null },
    })
    try {
      await result.renderOnce()
      await result.mockInput.pasteBracketedText("original message")
      result.mockInput.pressEnter()
      await entered.promise
      const pendingKey = h.draftKey()!
      if (navigated) h.signals.setForegroundId("later")
      await result.renderOnce()
      await result.mockInput.pasteBracketedText(newer)
      request.resolve({ ok: false, error: "creation failed" })
      expect(await opening).toEqual({ kind: "failed" })
      await result.renderOnce()
      expect(h.signals.foregroundId()).toBe(navigated ? "later" : undefined)
      expect(result.captureCharFrame()).toContain("[Pasted")
      expect(draftCache.get("other").text).toBe("other draft")
      expect(h.hasPendingTab(pendingKey)).toBe(false)
      expect(draftCache.hasDraft(pendingKey)).toBe(false)
      expect(h.recallFailedChat()).toEqual({ text: "original message" })
      expect(h.recallFailedChat()).toBeNull()
      result.mockInput.pressEnter()
      expect(submission).toEqual({ text: newer })
    } finally {
      result.renderer.destroy()
      h.dispose()
    }
  })

  it("clears the origin draft and keeps the destination draft when submit switches the foreground", async () => {
    const [foregroundId, setForegroundId] = createSignal<string | undefined>("chat-1")
    const draftCache = createDraftCache()
    draftCache.set("chat-2", { text: "destination draft", pastes: [], attachments: [] })
    // Mirrors /clear: the command backgrounds the origin tab synchronously
    // inside onSubmit, so the foreground changes before handleSubmit resumes.
    const result = await mountPrompt({
      draftCache,
      foregroundId,
      onSubmit: () => { setForegroundId("chat-2"); return true },
    })

    try {
      await result.renderOnce()
      await typeAsHuman(result.mockInput, "/clear")
      await result.renderOnce()

      result.mockInput.pressEnter()
      await Bun.sleep(0)
      await result.renderOnce()

      expect(draftCache.hasDraft("chat-1")).toBe(false)
      expect(draftCache.get("chat-2").text).toBe("destination draft")
      const frame = result.captureCharFrame()
      expect(frame).toContain("destination draft")
      expect(frame).not.toContain("/clear")
    } finally {
      result.renderer.destroy()
    }
  })

  it.each([
    ["at submit", () => false],
    ["after the command settles", () => ({ accepted: Promise.resolve(false) })],
  ] satisfies [string, ComposerProps["onSubmit"]][])("retains input rejected %s in the prompt and draft", async (_when, onSubmit) => {
    const [foregroundId] = createSignal<string | undefined>("chat-1")
    const draftCache = createDraftCache()
    const result = await mountPrompt({ draftCache, foregroundId, onSubmit })

    try {
      await result.renderOnce()
      await typeAsHuman(result.mockInput, "keep rejected text")
      await result.renderOnce()

      result.mockInput.pressEnter()
      await Bun.sleep(0)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("keep rejected text")
      expect(result.captureCharFrame()).toContain("keep rejected text")
    } finally {
      result.renderer.destroy()
    }
  })

  it("preserves text typed before the initial foreground chat finishes starting", async () => {
    const [foregroundId, setForegroundId] = createSignal<string | undefined>()
    const draftCache = createDraftCache()
    const result = await mountPrompt({ draftCache, foregroundId })

    try {
      await result.renderOnce()
      await result.mockInput.typeText("keep me")
      await Bun.sleep(10)
      await result.renderOnce()

      setForegroundId("chat-1")
      await Bun.sleep(0)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("keep me")
      expect(result.captureCharFrame()).toContain("keep me")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the prompt until the question dock replaces it in one frame, ignores keys meanwhile, and keeps the draft", async () => {
    const [question, setQuestion] = createSignal<QuestionBlock | undefined>()
    const draftCache = createDraftCache()
    const result = await mountPrompt({ draftCache, foregroundId: () => "chat-1", pendingQuestion: question })

    try {
      result.renderer.root.justifyContent = "flex-end"
      await result.renderOnce()
      await typeAsHuman(result.mockInput, "before")
      // A keystroke schedules a frame, and a slow host can still be painting
      // it here. A question that docks while that frame is in flight is laid
      // out by it, so the next frame would already show the dock. Finish the
      // frames first, so the question docks on the frame that this test counts.
      await result.renderOnce()
      const screen = () => result.captureSpans().lines.map(({ spans }) => ({
        text: spans.map(span => span.text).join("").trimEnd(),
        painted: spans.some(span => span.bg.a > 0),
      }))
      const blank = { text: "", painted: false }
      expect(screen().at(-2)?.text).toStartWith("╰")
      expect(screen().at(-1)).toEqual(blank)
      setQuestion({
        kind: "question",
        toolUseId: "tool-question",
        questions: [{
          question: "Continue?",
          choices: [{ kind: "option", choiceId: "yes", label: "Yes" }, { kind: "freeform", label: "Other" }],
          multiSelect: false,
        }],
        timestamp: 1,
      })
      await result.renderOnce()
      // The prompt stays on screen while the dock measures itself, and the
      // prompt area then swaps to the dock in one frame. A key the question
      // does not claim must not reach the prompt in between.
      expect(result.captureCharFrame()).toContain("> before")
      expect(result.captureCharFrame()).not.toContain("Continue?")
      result.mockInput.pressBackspace()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Continue?")
      expect(result.captureCharFrame()).not.toContain("> before")
      const open = screen()
      expect(open.at(-1)).toEqual(blank)
      expect(open.at(-2)?.text).toStartWith("┃")
      const title = open.findIndex(row => row.text.includes("▾"))
      await result.mockMouse.click(open[title]!.text.indexOf("▾"), title)
      await result.renderOnce()
      const folded = screen()
      expect(folded.slice(-3)).toEqual([blank, { text: expect.stringContaining("┃  ▸ Continue?"), painted: true }, blank])
      await result.mockMouse.click(folded.at(-2)!.text.indexOf("▸"), folded.length - 2)
      await result.renderOnce()
      expect(screen().at(-1)).toEqual(blank)
      expect(screen().at(-2)?.text).toStartWith("┃")
      setQuestion(undefined)
      await result.renderOnce()
      await typeAsHuman(result.mockInput, " after")
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("before after")
      expect(result.captureCharFrame()).toContain("before after")
    } finally {
      result.renderer.destroy()
    }
  })

  it("moves unsent question text into the prompt when the question leaves without this client's answer", async () => {
    const [question, setQuestion] = createSignal<QuestionBlock | undefined>()
    const draftCache = createDraftCache()
    const result = await mountPrompt({ draftCache, foregroundId: () => "chat-1", pendingQuestion: question })

    try {
      await result.renderOnce()
      await typeAsHuman(result.mockInput, "before")
      setQuestion({
        kind: "question",
        toolUseId: "tool-question",
        questions: [{
          question: "Continue?",
          choices: [{ kind: "option", choiceId: "yes", label: "Yes" }, { kind: "freeform", label: "Other" }],
          multiSelect: false,
        }],
        timestamp: 1,
      })
      await result.renderOnce()
      draftCache.questions.set("chat-1", "tool-question", { tab: 0, cursor: 1, answers: [{ picked: [], freeformPicked: true }], editorText: [["", "Amber draft"]] })
      setQuestion(undefined)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("before\n\nAmber draft")
      expect(draftCache.questions.get("chat-1", "tool-question")).toBeUndefined()
      expect(result.captureCharFrame()).toContain("Amber draft")
    } finally {
      result.renderer.destroy()
    }
  })

  it("preserves typed multiline drafts when switching sessions", async () => {
    const multilineDraft = ["line one", "line two", "line three", "line four", "line five", "line six"].join("\n")
    const [foregroundId, setForegroundId] = createSignal<string | undefined>("chat-1")
    const draftCache = createDraftCache()
    draftCache.set("chat-1", { text: multilineDraft, pastes: [], attachments: [] })
    const result = await mountPrompt({ draftCache, foregroundId })

    try {
      await result.renderOnce()
      await Bun.sleep(20)
      setForegroundId("chat-2")
      await Bun.sleep(20)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe(multilineDraft)
      expect(draftCache.get("chat-1").pastes).toEqual([])
      expect(result.captureCharFrame()).not.toContain("[Pasted")

      setForegroundId("chat-1")
      await Bun.sleep(20)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe(multilineDraft)
      expect(draftCache.get("chat-1").pastes).toEqual([])
      expect(result.captureCharFrame()).toContain("line one")
      expect(result.captureCharFrame()).toContain("line six")
      expect(result.captureCharFrame()).not.toContain("[Pasted")
    } finally {
      result.renderer.destroy()
    }
  })

  it("drops a clipboard image that resolves after a session switch", async () => {
    const [foregroundId, setForegroundId] = createSignal<string | undefined>("chat-1")
    const draftCache = createDraftCache()
    const clipboardResult = deferred<{ mediaType: string; data: string } | null>()
    const result = await mountPrompt({ draftCache, foregroundId, clipboardImage: clipboardResult.promise })

    try {
      await result.renderOnce()
      result.mockInput.pressKey("v", { ctrl: true })
      await Bun.sleep(0)

      setForegroundId("chat-2")
      await Bun.sleep(0)
      await result.renderOnce()

      clipboardResult.resolve({ mediaType: "image/png", data: "abc" })
      await Bun.sleep(0)
      await result.renderOnce()

      expect(draftCache.get("chat-1").attachments).toEqual([])
      expect(draftCache.get("chat-2").attachments).toEqual([])
      expect(result.captureCharFrame()).not.toContain("[Image #1]")
    } finally {
      result.renderer.destroy()
    }
  })
})
