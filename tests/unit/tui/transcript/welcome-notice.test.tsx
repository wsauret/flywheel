import { describe, expect, it } from "bun:test"
import { testRender } from "../../../helpers/tui-render.js"
import { TextRenderable, type Renderable, type RGBA } from "@opentui/core"
import { createSignal, type Accessor } from "solid-js"
import { createComponent } from "solid-js/web"
import { displayWidth } from "../../../../src/tui/terminal/text.js"
import type { ModuleRow } from "../../../../src/protocol/protocol-module.js"
import type { RuntimeIdentity } from "../../../../src/protocol/client/runtime/runtime-identity.js"
import type { UpdateStatusView } from "../../../../src/protocol/runtime/update-protocol-types.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { BOLD, UNDERLINE } from "../../../../src/tui/terminal/text-attributes.js"

const theme = resolveTheme(flywheelTheme, "dark")

/** The account home the card abbreviates paths against, and the account data
 *  root the font tip reads config from. Both are fixed fake paths, so the
 *  rendered card never depends on the developer's own account state. */
const ACCOUNT_HOME = "/Users/test"

interface RenderOptions { onDismissFontTip?: () => void; onOpenProfile?: () => void; runtimeIdentity?: Accessor<RuntimeIdentity | undefined>; showBuild?: Accessor<boolean>; availableWidth?: number; frameHeight?: number; projectRoot?: string; accountHome?: string; fontTipDismissed?: Accessor<boolean>; moduleRows?: readonly ModuleRow[]; branchName?: Accessor<string | undefined>; branchUpdating?: Accessor<boolean>; modelLabel?: Accessor<string | undefined>; profileName?: Accessor<string | undefined>; noProviderReady?: boolean; earlierChats?: string; setupAction?: Accessor<string>; afterFirstRender?: (result: Awaited<ReturnType<typeof testRender>>) => void | Promise<void>; releaseNotice?: Accessor<UpdateStatusView["releaseNotice"]>; onDismissReleaseNotice?: () => void }

interface RenderedSpan { readonly text: string; readonly fg: { equals(other: RGBA): boolean }; readonly attributes: number }

/** Renders the block in a terminal that gives its card `availableWidth` columns, and one to its left margin. */
async function renderSessionIntroSpans(options: RenderOptions = {}): Promise<{ frame: string; spans: readonly RenderedSpan[]; links: readonly string[] }> {
  const [{ SessionIntroBlock }, { ThemeProvider }] = await Promise.all([
    import("../../../../src/tui/transcript/welcome-notice.js"),
    import("../../../../src/tui/context/theme.js"),
  ])

  const result = await testRender(
    () => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(SessionIntroBlock, {
          runtimeIdentity: options.runtimeIdentity ?? (() => ({ version: "0.0.1", buildId: "3029f1ab99887766" })),
          showBuild: options.showBuild ?? (() => false),
          projectRoot: () => options.projectRoot ?? "/Users/test/Documents/GitHub/example-project/flywheel-tui",
          accountHome: options.accountHome ?? ACCOUNT_HOME,
          userDataRoot: `${options.accountHome ?? ACCOUNT_HOME}/.flywheel`,
          sessionKind: () => "chat",
          modelLabel: options.modelLabel ?? (() => "gpt-5.5 xhigh"),
          onOpenProfile: options.onOpenProfile ?? (() => {}),
          profileName: options.profileName ?? (() => "personal"),
          moduleRows: () => options.moduleRows ?? [],
          availableWidth: () => options.availableWidth ?? 90,
          noProviderReady: () => options.noProviderReady ?? false,
          ...(options.setupAction === undefined ? {} : { setupAction: options.setupAction }),
          earlierChats: () => options.earlierChats,
          branchName: options.branchName ?? (() => "main"),
          branchUpdating: options.branchUpdating ?? (() => false),
          onDismissFontTip: options.onDismissFontTip ?? (() => {}),
          fontTipDismissed: options.fontTipDismissed ?? (() => false),
          releaseNotice: options.releaseNotice === undefined ? undefined : { notice: options.releaseNotice, dismiss: options.onDismissReleaseNotice ?? (() => {}) },
        })
      },
    }),
    { width: 1 + (options.availableWidth ?? 90), height: options.frameHeight ?? 16 },
  )

  try {
    await result.renderOnce()
    if (options.afterFirstRender) {
      await options.afterFirstRender(result)
      await result.renderOnce()
    }
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    const links = descendants(result.renderer.root).flatMap((node) => node instanceof TextRenderable ? node.chunks.flatMap((chunk) => chunk.link ? [chunk.link.url] : []) : [])
    return { frame: result.captureCharFrame(), spans: result.captureSpans().lines.flatMap((line) => line.spans), links }
  } finally {
    result.renderer.destroy()
  }
}

async function renderSessionIntro(options: RenderOptions = {}): Promise<string> {
  return (await renderSessionIntroSpans(options)).frame
}

describe("SessionIntroBlock", () => {
  it("dismisses a wrapped font tip from its x", async () => {
    const [dismissed, setDismissed] = createSignal(false)
    const frame = await renderSessionIntro({
      fontTipDismissed: dismissed, onDismissFontTip: () => setDismissed(true),
      availableWidth: 38, frameHeight: 24,
      afterFirstRender: async (result) => {
        const lines = result.captureCharFrame().split("\n")
        const y = lines.findIndex(line => line.includes("Tip:"))
        expect(lines[y]?.trimEnd()).toEndWith("x")
        await result.mockMouse.click(lines[y]!.lastIndexOf("x"), y)
      },
    })
    expect(dismissed()).toBe(true)
    expect(frame).not.toContain("Tip:")
  })

  it("shows the runtime release notice, bold with a muted link, and dismisses from its x button", async () => {
    let dismissals = 0
    const notice = { version: "0.1.2", message: "Updated to v0.1.2. Got 1 feature and 2 fixes.", url: "https://github.com/wsauret/flywheel/releases" }
    const rendered = await renderSessionIntroSpans({
      releaseNotice: () => notice,
      afterFirstRender: async (result) => {
        const lines = result.captureCharFrame().split("\n")
        const y = lines.findIndex((line) => line.includes("Updated to"))
        if (y < 0) throw new Error("release notice is not rendered")
        await result.mockMouse.click(lines[y]!.trimEnd().lastIndexOf("x"), y)
      },
      onDismissReleaseNotice: () => { dismissals += 1 },
      frameHeight: 24,
    })
    expect(rendered.frame).toContain(notice.message)
    expect(rendered.frame).toContain(`${notice.url} for details`)
    const message = rendered.spans.find((span) => span.text.includes("Updated to"))
    expect((message?.attributes ?? 0) & BOLD).toBe(BOLD)
    expect(rendered.spans.find((span) => span.text.includes(notice.url))?.fg.equals(theme.textMuted)).toBe(true)
    expect((rendered.spans.find((span) => span.text.includes(notice.url))?.attributes ?? 0) & UNDERLINE).toBe(UNDERLINE)
    expect(rendered.links).toContain(notice.url)
    expect(dismissals).toBe(1)
    const narrow = await renderSessionIntroSpans({ releaseNotice: () => notice, availableWidth: 28, frameHeight: 32, fontTipDismissed: () => true })
    const lines = narrow.frame.split("\n").map((line) => line.trimEnd())
    expect(narrow.links).toContain(notice.url)
    const start = lines.findIndex((line) => line.includes("Updated to"))
    expect(start).toBeGreaterThanOrEqual(0)
    for (const line of lines.slice(start)) expect(displayWidth(line.trimStart())).toBeLessThanOrEqual(28)
  })

  it("updates module counts and command affordances on the same renderable", async () => {
    const { SessionIntroBlock } = await import("../../../../src/tui/transcript/welcome-notice.js")
    const { ThemeProvider } = await import("../../../../src/tui/context/theme.js")
    const [rows, setRows] = createSignal<readonly ModuleRow[]>([{ id: "cuts", label: "papercuts", value: "5 logged", action: { kind: "command", id: "drain" } }])
    const result = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() { return createComponent(SessionIntroBlock, {
      projectRoot: () => "/scratch", accountHome: "/scratch", userDataRoot: "/scratch/.flywheel", runtimeIdentity: () => undefined, showBuild: () => false,
      sessionKind: () => "chat", modelLabel: () => undefined, profileName: () => undefined, moduleRows: rows, availableWidth: () => 90, branchName: () => undefined, branchUpdating: () => false,
      onOpenProfile() {}, fontTipDismissed: () => true,
    }) } }), { width: 100, height: 16 })
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    try {
      await result.renderOnce()
      const row = descendants(result.renderer.root).find(node => node instanceof TextRenderable && node.plainText.includes("5 logged"))
      if (!row) throw new Error("Missing module row")
      setRows([{ id: "cuts", label: "papercuts", value: "12 logged", action: { kind: "command", id: "review" } }])
      await result.renderOnce()
      expect(descendants(result.renderer.root).includes(row)).toBe(true)
      expect(result.captureCharFrame()).toContain("12 logged")
      expect(result.captureCharFrame()).toContain("/review")
    } finally { result.renderer.destroy() }
  })
  it("names the earlier chats that this Flywheel cannot reach in the warning color, whole also in a narrow terminal", async () => {
    const earlierChats = "The earlier sessions of this project are in /srv/app-1a2b3c4d on studio."
    const { frame, spans } = await renderSessionIntroSpans({ earlierChats, availableWidth: 36, frameHeight: 24 })
    expect(frame.replace(/[│\s]+/g, " ")).toContain(earlierChats)
    expect(spans.find((span) => span.text.includes("The earlier sessions"))?.fg.equals(theme.warning)).toBeTrue()
    expect(await renderSessionIntro()).not.toContain("The earlier sessions")
  })

  it("replaces even a stale model and the tip with the connect or reconnect command", async () => {
    const pending = await renderSessionIntro({ modelLabel: () => undefined })
    expect(pending).not.toContain("model:")
    const frame = await renderSessionIntro({ profileName: () => undefined, noProviderReady: true, frameHeight: 20 })
    expect(frame).not.toContain("profile:")
    expect(frame).toContain("model:     none   /auth to connect one")
    expect(frame).toContain("Connect a model provider with /auth to start.")
    expect(frame).not.toContain("Tip:")
    expect(frame).not.toContain("/model")
    const expired = await renderSessionIntro({ noProviderReady: true, setupAction: () => "Reconnect ChatGPT Subscription" })
    expect(expired).toContain("Reconnect ChatGPT Subscription with /auth to start.")
  })

  it("updates the branch when Git HEAD changes", async () => {
    const [branchName, setBranchName] = createSignal<string | undefined>("main")
    const frame = await renderSessionIntro({
      branchName,
      afterFirstRender: () => { setBranchName("feature/reactive-branch") },
    })

    expect(frame).toContain("branch:    feature/reactive-branch")
    expect(frame).not.toContain("branch:    main")
  })

  it("mutes the branch while it is the last known one, in place", async () => {
    const [branchUpdating, setBranchUpdating] = createSignal(true)
    const colorOf = async (afterFirstRender?: () => void) => {
      const { frame, spans } = await renderSessionIntroSpans({ branchUpdating, ...(afterFirstRender === undefined ? {} : { afterFirstRender }) })
      const span = spans.find(({ text }) => text.trim() === "main" || text.endsWith(" main"))
      if (span === undefined) throw new Error("Missing the branch")
      return { frame, muted: span.fg.equals(theme.textMuted) }
    }
    const held = await colorOf()
    const read = await colorOf(() => { setBranchUpdating(false) })
    expect([held.muted, read.muted]).toEqual([true, false])
    expect(read.frame).toBe(held.frame)
  })

  it("shows the live backend identity, the build only when enabled, and no version before identity arrives", async () => {
    const [identity, setIdentity] = createSignal<RuntimeIdentity | undefined>(undefined)
    const [showBuild, setShowBuild] = createSignal(false)
    const runtime = { version: "0.0.10", buildId: "3029f1abdeadbeef" }
    const unavailable = await renderSessionIntro({
      runtimeIdentity: identity,
      showBuild,
      afterFirstRender: async (result) => {
        expect(result.captureCharFrame()).not.toContain("(v")
        setIdentity(runtime)
        await result.renderOnce()
        expect(result.captureCharFrame()).toContain(">_ Flywheel (v0.0.10)")
        setShowBuild(true)
        await result.renderOnce()
        expect(result.captureCharFrame()).toContain(">_ Flywheel (v0.0.10 build 3029f1ab)")
        setIdentity({ version: "0.0.10", buildId: null })
      },
    })
    expect(unavailable).toContain(">_ Flywheel (v0.0.10 build unavailable)")
    const narrow = await renderSessionIntro({ runtimeIdentity: () => runtime, showBuild, availableWidth: 28, frameHeight: 24 })
    expect(narrow).toContain("3029f1ab)")
  })

  it("collapses and abbreviates Windows home paths", async () => {
    const frame = await renderSessionIntro({
      accountHome: "C:\\Users\\test",
      projectRoot: "C:\\Users\\test\\Documents\\GitHub\\example-project\\flywheel-tui",
    })

    expect(frame).toContain("project:   ~\\Documents\\…\\example-project\\flywheel-tui")
  })

  it("shows the session facts and opens the profile picker without repeating the tab shortcuts", async () => {
    let opened = 0
    const { frame, spans } = await renderSessionIntroSpans({
      onOpenProfile: () => { opened++ },
      afterFirstRender: async (result) => {
        const lines = result.captureCharFrame().split("\n")
        const y = lines.findIndex((line) => line.includes("profile:"))
        expect(lines[y]).toContain("profile:   personal   /profile to change")
        await result.mockMouse.click(lines[y]!.indexOf("/profile"), y)
      },
    })
    expect(opened).toBe(1)
    expect(spans.find((span) => span.text.includes("/profile"))?.fg.equals(theme.primary)).toBe(true)
    expect(frame).toContain(">_ Flywheel (v0.0.1)")
    expect(frame).not.toContain("session:   chat")
    expect(frame).toContain("model:     gpt-5.5 xhigh   /model to change")
    expect(frame).toContain("project:   ~/Documents/…/example-project/flywheel-tui")
    expect(frame).not.toContain("Each tab is one session")
    expect(frame).not.toContain("ctrl+n")
    expect(frame).not.toContain("? help")
  })

  it("distinguishes module commands, values, hints and warnings by colour", async () => {
    const { frame, spans } = await renderSessionIntroSpans({ moduleRows: [
      { id: "papercuts", label: "papercuts", value: "10 logged", action: { kind: "command", id: "papercuts" } },
      { id: "definition-overrides", label: "overrides", value: "2 with upstream updates", hint: "ask to review them" },
      { id: "synthetic", label: "bench", value: "1 failing", tone: "warning" },
    ] })

    expect(frame).toContain("papercuts: 10 logged   /papercuts")
    expect(frame.match(/papercuts:/g)).toHaveLength(1)
    expect(spans.find((span) => span.text.includes("/papercuts"))?.fg.equals(theme.primary)).toBe(true)
    expect(spans.find((span) => span.text.includes("10 logged"))?.fg.equals(theme.text)).toBe(true)
    expect(frame).toContain("overrides: 2 with upstream updates   ask to review them")
    expect(frame).toContain("bench:     1 failing")
    expect(spans.find((span) => span.text.includes("ask to review them"))?.fg.equals(theme.textMuted)).toBe(true)
    expect(spans.find((span) => span.text.includes("1 failing"))?.fg.equals(theme.warning)).toBe(true)
  })

  it("truncates a module command row to the welcome card width", async () => {
    const frame = await renderSessionIntro({ availableWidth: 28, frameHeight: 24, moduleRows: [{ id: "papercuts", label: "papercuts", value: "12345 logged", action: { kind: "command", id: "papercuts" } }] })
    const row = frame.split("\n").find((line) => line.includes("papercuts:"))

    expect(row).toBeDefined()
    expect(displayWidth((row?.split("│")[1] ?? "").trimEnd())).toBeLessThanOrEqual(26)
    expect(row).toContain("/papercuts")
  })
})
