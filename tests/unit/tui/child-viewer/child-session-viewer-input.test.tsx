/** @jsxImportSource @opentui/solid */
import { projectFilesFrom } from "../../../helpers/project-files.js"
import { afterEach, describe, expect, it, mock } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { PasteEvent } from "@opentui/core"
import { createKeymap } from "../../../../src/tui/terminal/keymap/keymap.js"
import { createSignal, For } from "solid-js"
import { useKeyboard } from "@opentui/solid"
import { testRender } from "../../../helpers/tui-render.js"
import { runtimeQuery } from "../../../helpers/runtime-dispatch.js"
import { ChildSessionViewer, createChildSessionViewerInput as createInput } from "../../../../src/tui/child-viewer/child-session-viewer.js"
import { createTerminalChatSubmissions } from "../../../../src/tui/hooks/create-chat-submissions.js"
import { createChatSubmissions, type QueuedRecall } from "../../../../src/protocol/client/chat/chat-submissions.js"
import { createComposerReturns } from "../../../../src/protocol/client/chat/composer-returns.js"
import type { FrontendMutation } from "../../../../src/protocol/runtime/app-service-types.js"
import { normalizeChatInput, type ChatInput, type ChatInputLike } from "../../../../src/infra/substrate/events/chat-input.js"
import { childBodyProps, openerViewerProps, viewerComposer, viewerSurface } from "./_child-session-viewer-fixtures.js"
import { transcriptOf } from "../transcript/output-window/_output-window-transcript.js"
import { ComposerBody, ComposerFrame, composerBodyGeometry } from "../../../../src/tui/components/composer/frame/composer-frame.js"
import { ThemeProvider, useTheme } from "../../../../src/tui/context/theme.js"
import { createChildViewerOpener } from "../../../../src/tui/child-viewer/create-child-viewer-opener.js"
import { createModalStack, createOverlayLayers } from "../../../../src/tui/components/modal-stack.js"
import { createPromptBorderChunks } from "../../../../src/tui/components/composer/frame/composer-border-labels.js"
import { TickPoolProvider } from "../../../../src/tui/context/tick-pool-context.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { temporaryDirectories } from "../../../helpers/directories.js"

const renders: Awaited<ReturnType<typeof testRender>>[] = []
const temporaryDirectory = temporaryDirectories()
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
const imagePaste = (bytes: Buffer) => new PasteEvent(bytes, { mimeType: "image/png" })
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })

async function createChildSessionViewerInput(deps: { onClose: () => void; onSubmit: (input: ChatInput) => Promise<boolean>; dispatchCommand?: (text: string) => Promise<boolean>; composer?: ReturnType<typeof viewerComposer> }, openModel = () => {}) {
  const input = createInput({ ...deps.composer ?? viewerComposer(), onClose: deps.onClose, dispatchCommand: deps.dispatchCommand ?? (async () => false) })
  input.bindMessaging({ admits: () => true, shown: () => true, send: deps.onSubmit })
  function Prompt() {
    const { theme } = useTheme()
    const editor = input.mountEditor()
    useKeyboard(input.onKey)
    const border = createPromptBorderChunks({ theme, lineWidth: () => 80, status: () => null,
      layout: () => ({ modelLabel: "Child model high", hints: [], update: undefined, sessionsClickHint: null }) })
    return <ComposerFrame theme={theme} width={80} popupHeight={editor.popupHeight()} popup={<editor.Popup width={76} />} bodyHeight={composerBodyGeometry(80, input.lines()).height}
      topRightChunks={border.topRightChunks} bottomLeftChunks={border.bottomLeftChunks} bottomRightChunks={border.bottomRightChunks} controls={border.controls} actions={{ model: openModel }}>
      <ComposerBody theme={theme} width={80} lines={input.lines()} text={input.text()} placeholder="Message this subagent"
        attach={(prompt) => { input.attach(prompt); prompt.focus() }} onSubmit={input.submit} />
    </ComposerFrame>
  }
  const render = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider><Prompt /></TickPoolProvider></ThemeProvider>, { width: 80, height: 12 })
  renders.push(render)
  await render.renderOnce()
  return input
}

describe("child session viewer input owner", () => {
  it("routes completion through the viewer overlay before navigation and submits only the chosen command", async () => {
    const overlay = createOverlayLayers()
    const dispatched: string[] = []
    const history: string[] = []
    const query = Promise.withResolvers<string>()
    const places = createChildViewerOpener({
      viewerLayer: overlay.viewer, showToast: () => {}, openModuleSession: async () => false, chatInFront: () => "chat",
      dispatchCommand: async (text) => { dispatched.push(text); return text !== "/set" },
      composer: viewerComposer({
        keymap: createKeymap({ help: "ctrl+g" }).keymap,
        history: { entries: () => history, add: (text) => { history.push(text) } },
        projectFiles: projectFilesFrom(async (token) => { query.resolve(token); return ["src/view.ts"] }),
      }),
      viewer: () => openerViewerProps(),
    })
    await places.openChild({ id: "child", kind: "subagent" })
    const render = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
      <For each={overlay.viewer.stack}>{(entry) => <box position="absolute">{typeof entry.element === "function" ? entry.element() : entry.element}</box>}</For>
    </TickPoolProvider></ThemeProvider>, { width: 100, height: 32 })
    renders.push(render)
    await render.flush()
    overlay.viewer.paste("/")
    await render.flush()
    const menu = render.captureCharFrame()
    expect(menu).toMatch(/\/settings +Change how it works/)
    expect(menu.indexOf("/settings")).toBeLessThan(menu.indexOf("/effort"))
    overlay.input({ name: "down" })
    overlay.input({ name: "tab" })
    await render.flush()
    expect(render.captureCharFrame()).toContain("> /effort")
    expect(dispatched).toEqual([])
    overlay.input({ name: "return" })
    await render.flush()
    expect(dispatched).toEqual(["/effort"])
    expect(history).toEqual(["/effort "])
    overlay.viewer.paste("/con")
    await render.flush()
    overlay.input({ name: "escape" })
    await render.flush()
    expect(render.captureCharFrame()).toContain("> /con")
    expect(render.captureCharFrame()).not.toContain("also /config")
    overlay.viewer.paste("f")
    await render.flush()
    const rows = render.captureCharFrame().split("\n")
    const y = rows.findIndex(row => row.includes("also /config"))
    expect(y).toBeGreaterThan(0)
    await render.mockMouse.click(rows[y]!.indexOf("/settings") + 1, y)
    await render.flush()
    expect(dispatched).toEqual(["/effort", "/settings"])
    overlay.viewer.paste("see @vie")
    expect(await query.promise).toBe("vie")
    await render.flush()
    expect(render.captureCharFrame()).toContain("@view.ts")
    overlay.input({ name: "return" })
    await render.flush()
    expect(render.captureCharFrame()).toContain("> see @src/view.ts ")
    overlay.input({ name: "p", ctrl: true })
    overlay.input({ name: "g", ctrl: true })
    overlay.input({ name: "r", ctrl: true })
    await render.flush()
    expect(dispatched).toEqual(["/effort", "/settings", "/help"])
    expect(render.captureCharFrame()).toContain("> see @src/view.ts ")
    overlay.input({ name: "a", ctrl: true, shift: true })
    overlay.input({ name: "backspace" })
    overlay.viewer.paste("/set")
    await render.flush()
    overlay.input({ name: "return" })
    await render.flush()
    expect(dispatched.at(-1)).toBe("/set")
    expect(render.captureCharFrame()).toContain("> /set")
    overlay.input({ name: "escape" })
    expect(overlay.viewer.stack).toHaveLength(0)
  })

  it("sends through the terminal owner and claims its unread return without a duplicate queued row", async () => {
    const sent: FrontendMutation[] = []
    const lanes = { onLane: () => () => {} }
    const dispatch = async (mutation: FrontendMutation) => { sent.push(mutation); return { ok: true as const } }
    const submissions = createTerminalChatSubmissions({
      lanes, dispatch: (sessionId, input) => dispatch({ type: "session.send", sessionId, input }), report: () => {},
    })
    const input = createInput({ onClose: () => {}, dispatchCommand: async () => false, ...viewerComposer() })
    const [transcript, setTranscript] = createSignal(transcriptOf([]))
    const surface = viewerSurface("subagent", { transcript: { ...transcript(), visibleRange: () => transcript().visibleRange() } })
    const render = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
      <ChildSessionViewer {...childBodyProps()} sessionId="child" input={input} createSurface={() => surface}
        active={() => true} focused={() => true} appService={{ dispatch: async () => { throw new Error("viewer bypassed its submission owner") }, query: async () => { throw new Error("unexpected query") } }}
        submissions={{ send: submissions.sendWithReceipt, recallQueued: submissions.recallQueued, recalled: submissions.recalled }}
        onClose={() => {}} showToast={() => {}} readingsOf={() => []} />
    </TickPoolProvider></ThemeProvider>, { width: 100, height: 32 })
    renders.push(render)
    try {
      await render.flush()
      input.onPaste("unread guidance")
      input.submit()
      await render.flush()
      const mutation = sent[0]
      if (mutation?.type !== "session.send") throw new Error("expected session.send")
      const submitted = normalizeChatInput(mutation.input)
      expect(submitted.submissionIds).toHaveLength(1)
      const id = submitted.submissionIds![0]!
      expect(submissions.ownsSubmission(id)).toBe(true)
      expect(input.text()).toBe("")
      const queued = { kind: "userMessage" as const, id: `person:${id}`, content: submitted.text, timestamp: 1, pending: true, injected: false, submissionIds: [id] }
      setTranscript(transcriptOf([queued]))
      submissions.observe("child", [queued], { startBlockIndex: 0 }, "deltas")
      await render.flush()
      expect(render.captureCharFrame().match(/unread guidance/g)).toHaveLength(1)
      const appended: string[] = []
      const claims: string[][] = []
      const returned = { noticeId: `returned-input:child:person:${id}`, sourceSessionId: "child", sourceName: "Child", input: submitted }
      const coordinator = createComposerReturns({
        client: { ...lanes, dispatch: async (claim) => { claims.push([...claim.submissionIds]); return { ok: true, kind: "claimed", items: [returned] } } },
        submissions: () => submissions,
        append: (_parent, item) => { appended.push(item.input.text) }, report: () => {},
      })
      coordinator.own(["parent"])
      coordinator.observe("parent", { kind: "window", reason: "install", adopted: [{ kind: "system", id: returned.noticeId, message: "Child finished", timestamp: 2 }] })
      await Bun.sleep(0)
      expect(claims).toEqual([[id]])
      expect(appended).toEqual(["unread guidance"])
      coordinator.dispose()
    } finally { submissions.dispose() }
  })
  it.each(["recalled", "taken"] as const)("shows a queued message either in the transcript or in the prompt, never both (%s, PI-INTERACTION-227)", async (outcome) => {
    const queued = { kind: "userMessage" as const, id: "row", content: "queued guidance", timestamp: 1, pending: true, injected: false, submissionIds: ["a"] }
    const reports: string[] = []
    // The transcript never changes here: the runtime's own delta lags behind the reply.
    const submissions = createTerminalChatSubmissions({
      lanes: { onLane: () => () => {} }, dispatch: async () => ({ ok: true }), report: (message) => { reports.push(message) },
      transcript: () => ({ blocks: [queued], hasNewer: false }),
    })
    const input = createInput({ onClose: () => {}, dispatchCommand: async () => false, ...viewerComposer() })
    const surface = viewerSurface("subagent", { transcript: transcriptOf([queued]) })
    const render = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
      <ChildSessionViewer {...childBodyProps()} sessionId="child" input={input} createSurface={() => surface}
        active={() => true} focused={() => true}
        appService={{ dispatch: async () => { throw new Error("unexpected dispatch") }, query: runtimeQuery({ recallQueuedMessage: () => outcome === "recalled" ? { text: "queued guidance", submissionIds: ["a"] } : null }) }}
        submissions={{ send: submissions.sendWithReceipt, recallQueued: submissions.recallQueued, recalled: submissions.recalled }}
        onClose={() => {}} showToast={() => {}} readingsOf={() => []} />
    </TickPoolProvider></ThemeProvider>, { width: 100, height: 32 })
    renders.push(render)
    try {
      await render.flush()
      expect(render.captureCharFrame()).toContain("queued guidance")
      input.onKey({ name: "up" })
      await Bun.sleep(0)
      await render.flush()
      expect(input.text()).toBe(outcome === "recalled" ? "queued guidance" : "")
      const frame = render.captureCharFrame()
      expect(frame.match(/queued guidance/g)).toHaveLength(1)
      expect(frame).not.toContain("earlier message")
      expect(reports).toEqual(outcome === "recalled" ? [] : ["The agent already has this message, so it cannot be recalled."])
    } finally { submissions.dispose() }
  })
  it.each([true, false])("waits for the send receipt before returning the finished viewer draft (accepted=%s)", async (accepted) => {
    const reply = Promise.withResolvers<boolean>()
    const moved: string[] = []
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: () => reply.promise })
    input.bindMessaging({ admits: () => true, shown: () => true, sessionId: () => "child", send: () => reply.promise, returnDraft: (value) => { moved.push(typeof value === "string" ? value : value.text) } })
    input.onPaste("sent")
    input.submit()
    input.onPaste(" edits")
    input.finish()
    expect(moved).toEqual([])
    reply.resolve(accepted)
    await Bun.sleep(0)
    expect(moved).toEqual([accepted ? " edits" : "sent edits"])
    expect(input.text()).toBe("")
  })
  it("keeps project commands out of a child agent's messages", async () => {
    const send = mock(async () => true)
    const report = mock((_message: string) => {})
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: send, composer: { ...viewerComposer(), report } })
    input.onPaste("! pwd")
    input.submit()
    expect(send).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledTimes(1)
    expect(input.text()).toBe("! pwd")
  })
  it("routes slash text through the command dispatcher, never to the agent, and keeps a refused command", async () => {
    const sent: string[] = []
    const dispatched: string[] = []
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async (message) => { sent.push(message.text); return true }, dispatchCommand: async (text) => { dispatched.push(text); return text === "/effort" } })
    for (const typed of ["/xyzzy", "/compact"]) {
      input.onPaste(typed)
      input.submit()
      await Bun.sleep(0)
      expect(input.text()).toBe(typed)
      for (let index = 0; index < typed.length; index++) input.onKey({ name: "backspace" })
    }
    input.onPaste("/effort")
    input.submit()
    await Bun.sleep(0)
    expect(input.text()).toBe("")
    expect(dispatched).toEqual(["/xyzzy", "/compact", "/effort"])
    expect(sent).toEqual([])
  })
  it("preserves edits made while submission awaits acknowledgement", async () => {
    const acknowledgement = Promise.withResolvers<boolean>()
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: () => acknowledgement.promise })
    input.onPaste("submitted")
    input.submit()
    input.onPaste(" newer")
    acknowledgement.resolve(true)
    await Bun.sleep(0)
    expect(input.text()).toBe(" newer")
    const moved: string[] = []
    input.bindMessaging({ admits: () => true, shown: () => true, sessionId: () => "child", send: async () => true, returnDraft: (value) => { moved.push(typeof value === "string" ? value : value.text) } })
    input.finish()
    expect(moved).toEqual([" newer"])
  })
  it("keeps the normal model control clickable without the global shortcut strip", async () => {
    const openModel = mock(() => {})
    await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async () => true }, openModel)
    const render = renders.at(-1)!
    const rows = render.captureCharFrame().split("\n")
    const y = rows.findIndex((row) => row.includes("Child model high"))
    const x = rows[y]!.indexOf("Child model high")
    expect(y).toBe(0)
    await render.mockMouse.pressDown(x + 1, y)
    await render.mockMouse.release(x + 1, y)
    expect(openModel).toHaveBeenCalledTimes(1)
    // A press can leave a frame in flight, and no capture can read during a frame.
    await render.renderOnce()
    expect(render.captureCharFrame()).not.toContain("ctrl+n")
    expect(render.captureCharFrame()).not.toContain("sessions")
  })
  it("uses the ordinary frame geometry and grows for a multiline message", async () => {
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async () => true })
    const render = renders.at(-1)!
    expect(composerBodyGeometry(80, input.lines())).toEqual({ width: 76, height: 3, top: 1 })
    // A terminal that reports no cursor colour gets the theme's primary colour.
    expect(render.renderer.getCursorState().color.equals(resolveTheme(flywheelTheme, "dark").primary)).toBe(true)
    input.onPaste("one\ntwo\nthree\nfour")
    await render.renderOnce()
    expect(input.lines()).toBe(4)
    expect(composerBodyGeometry(80, input.lines())).toEqual({ width: 76, height: 4, top: 0 })
    const frame = render.captureCharFrame()
    for (const line of ["one", "two", "three", "four"]) expect(frame).toContain(line)
    expect(frame).toContain(">")
  })

  it("claims keys inside the modal without leaking shortcuts or double typing", async () => {
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async () => true })
    const modal = createModalStack()
    modal.push(null, { onKey: input.onKey, onPaste: input.onPaste })
    const parent = mock(() => {})
    const preventDefault = mock(() => {})
    await renders.at(-1)!.mockInput.typeText("a")
    expect(input.text()).toBe("a")
    for (const event of [{ name: "n", ctrl: true }, { name: "w", ctrl: true }]) {
      if (!modal.input({ ...event, preventDefault })) parent()
    }
    expect(parent).not.toHaveBeenCalled()
    expect(preventDefault).toHaveBeenCalledTimes(2)
  })

  it("preserves a multiline message and uses modified Enter for a newline", async () => {
    const submit = mock(async (_input: ChatInput) => true)
    const close = mock(() => {})
    const input = await createChildSessionViewerInput({ onClose: close, onSubmit: submit })
    input.onPaste("first\nsecond")
    input.onKey({ name: "return", shift: true })
    input.onPaste("third")
    input.onKey({ name: "return" })
    await Promise.resolve()
    expect(submit.mock.calls).toEqual([[{ text: "first\nsecond\nthird" }]])
    expect(close).not.toHaveBeenCalled()
  })

  it("routes transcript paging inside the viewer", async () => {
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async () => true })
    const output = mock(() => {})
    input.bindOutput(output)

    input.onKey({ name: "pageup" })
    input.onKey({ name: "pagedown" })

    expect(output).toHaveBeenNthCalledWith(1, "page-up")
    expect(output).toHaveBeenNthCalledWith(2, "page-down")
  })

  it("keeps the viewer open on Left and closes on Escape without sending", async () => {
    const submit = mock(async (_input: ChatInput) => true)
    const close = mock(() => {})
    const input = await createChildSessionViewerInput({ onClose: close, onSubmit: submit })

    input.onKey({ name: "left" })
    expect(close).not.toHaveBeenCalled()
    input.onPaste("draft")
    input.onKey({ name: "escape" })

    expect(submit).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("preserves the draft when admission refuses keyboard, paste, and submit", async () => {
    const [messageable, setMessageable] = createSignal(true)
    const submit = mock(async (_input: ChatInput) => true)
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: submit })
    input.bindMessaging({ admits: messageable, shown: messageable, send: submit })

    input.onPaste("visible draft")
    setMessageable(false)
    input.onPaste("hidden paste")
    input.onKey({ name: "h", sequence: "h" })
    input.onKey({ name: "return" })
    expect(input.text()).toBe("visible draft")
    expect(submit).not.toHaveBeenCalled()
  })
  it("recalls unread input on empty first-row Up and preserves intervening edits", async () => {
    const recalled = Promise.withResolvers<QueuedRecall>()
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async () => true })
    const recall = mock(() => recalled.promise)
    input.bindMessaging({ admits: () => true, shown: () => true, send: async () => true, sessionId: () => "child", recall })
    input.onKey({ name: "up" })
    input.onPaste("new draft")
    recalled.resolve({ kind: "input", input: { text: "queued words" } })
    await Bun.sleep(0)
    expect(input.text()).toBe("new draft\n\nqueued words")
    input.onKey({ name: "up" })
    expect(recall).toHaveBeenCalledTimes(1)
  })
  it("opens history only after a recall that answers history and inserts without sending", async () => {
    const send = mock(async () => true)
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: send })
    const pending = Promise.withResolvers<QueuedRecall>()
    input.bindMessaging({ admits: () => true, shown: () => true, send, recall: () => pending.promise })
    input.onKey({ name: "up" })
    const render = renders.at(-1)!
    await render.flush()
    expect(render.captureCharFrame()).not.toContain("earlier message")
    pending.resolve({ kind: "history" })
    await render.flush()
    expect(render.captureCharFrame()).toContain("earlier message")
    input.onKey({ name: "return" })
    expect(input.text()).toBe("earlier message")
    expect(send).not.toHaveBeenCalled()
  })
  it("returns a recall that settles after finish to the parent draft", async () => {
    const recalled = Promise.withResolvers<QueuedRecall>()
    const moved: string[] = []
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async () => true })
    input.bindMessaging({ admits: () => true, shown: () => true, send: async () => true, sessionId: () => "child", recall: () => recalled.promise,
      returnDraft: (value) => { moved.push(typeof value === "string" ? value : value.text) } })
    input.onKey({ name: "up" })
    input.finish()
    recalled.resolve({ kind: "input", input: { text: "recalled words" } })
    await Bun.sleep(0)
    expect(moved).toEqual(["recalled words"])
    expect(input.text()).toBe("")
  })

  it("routes a terminal image paste through the modal into an image marker and sends its bytes", async () => {
    const sent: ChatInput[] = []
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async (message) => { sent.push(message); return true } })
    const modal = createModalStack()
    modal.push(null, { onKey: input.onKey, onPaste: input.onPaste })
    const bytes = Buffer.from("image-bytes")
    modal.paste(new TextDecoder().decode(bytes), imagePaste(bytes))
    input.onPaste(" what is this?")
    expect(input.text()).toBe("[Image #1] what is this?")
    input.submit()
    await Bun.sleep(0)
    expect(sent).toEqual([{ text: "[Image #1] what is this?", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: bytes.toString("base64") }] }])
    expect(input.text()).toBe("")
  })
  it("turns a dropped image path into a marker and sends the image once it loads", async () => {
    const file = path.join(temporaryDirectory("viewer-drop-"), "photo.png")
    fs.writeFileSync(file, PNG)
    const sent = Promise.withResolvers<ChatInput>()
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async (message) => { sent.resolve(message); return true } })
    input.onPaste(file)
    expect(input.text()).toBe("[Image #1]")
    input.submit()
    expect(await sent.promise).toMatchObject({ text: "[Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", name: "photo.png" }] })
    await Bun.sleep(0)
    expect(input.text()).toBe("")
    // A send started before the handoff must not become a new assignment.
    const settled = Promise.withResolvers<{ to: string; draft: ChatInputLike }>()
    input.bindMessaging({ admits: () => true, shown: () => true,
      send: async draft => { settled.resolve({ to: "child", draft }); return true },
      returnDraft: draft => settled.resolve({ to: "parent", draft }),
    })
    input.onPaste(file)
    input.submit()
    input.finish()
    expect(await settled.promise).toMatchObject({ to: "parent", draft: { attachments: [{ name: "photo.png" }] } })
  })
  it("pastes a clipboard image on ctrl+v", async () => {
    const composer = viewerComposer({ clipboard: { copy: async () => "clipboard", readImage: async () => ({ mediaType: "image/png", data: "aW1n" }) } })
    const sent: ChatInput[] = []
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async (message) => { sent.push(message); return true }, composer })
    input.onKey({ name: "v", ctrl: true })
    await Bun.sleep(0)
    expect(input.text()).toBe("[Image #1]")
    input.submit()
    await Bun.sleep(0)
    expect(sent).toEqual([{ text: "[Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "aW1n" }] }])
  })
  it("takes /attach files while its composer is mounted and gives them back to the chat composer after", async () => {
    const composer = viewerComposer()
    const chat: string[] = []
    composer.attachSlot.register(() => (items) => { chat.push(...items.map((item) => item.data)); return { attached: items.length, stopped: null } })
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async () => true, composer })
    expect(composer.attachSlot.capture()?.([{ mediaType: "image/png", data: "aW1n" }])).toEqual({ attached: 1, stopped: null })
    expect(input.text()).toBe("[Image #1]")
    renders.pop()!.renderer.destroy()
    composer.attachSlot.capture()?.([{ mediaType: "image/png", data: "Y2hhdA==" }])
    expect(chat).toEqual(["Y2hhdA=="])
  })
  it("recalls a queued message with its images after the draft's own, renumbered past them", async () => {
    const recalled = Promise.withResolvers<QueuedRecall>()
    const sent: ChatInput[] = []
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async (message) => { sent.push(message); return true } })
    input.bindMessaging({ admits: () => true, shown: () => true, send: async (message) => { sent.push(message); return true }, sessionId: () => "child", recall: () => recalled.promise })
    input.onKey({ name: "up" })
    input.onPaste("", imagePaste(Buffer.from("mine")))
    recalled.resolve({ kind: "input", input: { text: "[Image #1] queued", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "cXVldWVk" }] } })
    await Bun.sleep(0)
    expect(input.text()).toBe("[Image #1]\n\n[Image #2] queued")
    input.submit()
    await Bun.sleep(0)
    expect(sent).toEqual([{ text: "[Image #1]\n\n[Image #2] queued", attachments: [
      { marker: "[Image #1]", mediaType: "image/png", data: Buffer.from("mine").toString("base64") },
      { marker: "[Image #2]", mediaType: "image/png", data: "cXVldWVk" },
    ] }])
  })
  it("returns a finished viewer's draft to the chat that it opened over, whatever chat started the child and wherever the person is by then", async () => {
    const overlay = createOverlayLayers()
    const moved: unknown[] = []
    const reply = Promise.withResolvers<{ ok: true }>()
    const row = viewerSurface("subagent").summary()!
    if (row.kind !== "subagent") throw new Error("expected a subagent row")
    const [finished, setFinished] = createSignal(false)
    let front = "fork"
    const places = createChildViewerOpener({
      viewerLayer: overlay.viewer, showToast: () => {}, openModuleSession: async () => false, dispatchCommand: async () => false, composer: viewerComposer(),
      chatInFront: () => front, returnDraft: (chat, input) => { moved.push([chat, normalizeChatInput(input).text]) },
      viewer: () => openerViewerProps({
        createSurface: () => viewerSurface("subagent", { summary: () => ({ ...row, ...(finished() ? { runOutcome: "completed" as const } : {}) }) }),
        submissions: createChatSubmissions({ lanes: { onLane: () => () => {} }, dispatch: () => reply.promise }),
      }),
    })
    await places.openChild({ id: "child", kind: "subagent" })
    const render = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
      <For each={overlay.viewer.stack}>{(entry) => <box position="absolute">{typeof entry.element === "function" ? entry.element() : entry.element}</box>}</For>
    </TickPoolProvider></ThemeProvider>, { width: 100, height: 32 })
    renders.push(render)
    await render.flush()
    overlay.viewer.paste("sent")
    overlay.viewer.input({ name: "return" })
    overlay.viewer.paste(" and unsent")
    setFinished(true)
    await render.flush()
    expect(moved).toEqual([])
    // The send settles after the person closed the view and went to another chat.
    overlay.viewer.input({ name: "escape" })
    front = "other"
    reply.resolve({ ok: true })
    await Bun.sleep(1)
    expect(moved).toEqual([["fork", " and unsent"]])
  })
  it("returns a finished viewer's draft to the parent with its images", async () => {
    const moved: ChatInputLike[] = []
    const input = await createChildSessionViewerInput({ onClose: () => {}, onSubmit: async () => true })
    input.bindMessaging({ admits: () => true, shown: () => true, sessionId: () => "child", send: async () => true, returnDraft: (value) => { moved.push(value) } })
    input.onPaste("look ")
    input.onPaste("", imagePaste(Buffer.from("draft")))
    input.finish()
    expect(moved).toEqual([{ text: "look [Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: Buffer.from("draft").toString("base64") }] }])
    expect(input.text()).toBe("")
  })
})
