/** @jsxImportSource @opentui/solid */

import { NativeSession, type CliRenderer } from "@opentui/core"
import { render, useRenderer } from "@opentui/solid"
import { ModalProvider } from "@tui/components/modal/modal"
import { QuestionInputProvider } from "./question/question-input.js"
import { KeymapProvider } from "@tui/context/keymap"
import { ThemeProvider } from "@tui/context/theme"
import { TerminalSizeProvider } from "@tui/context/terminal-size"
import { TickPoolProvider } from "@tui/context/tick-pool-context"
import { ToastProvider } from "@tui/context/toast"
import type { ParentProps } from "solid-js"
import { ErrorBoundary, onCleanup } from "solid-js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import type { LaunchState } from "../../infra/update/distribution/launch-state.js"
import type { RequestedSession } from "../hooks/create-launch-state.js"
import { Log } from "../../infra/diagnostics/log.js"
import { DebugLog } from "../../infra/diagnostics/debug-log.js"
import { startupTrace } from "../../infra/diagnostics/startup-trace.js"
import type { createStartupTimeline } from "../../infra/diagnostics/startup-timeline.js"
import { probeDrain, renderProbeEnabled, renderProbeFrame } from "../../infra/substrate/output/render-probe.js"
import { fontInstallSummary, getFontStatus, installBundledFont } from "../../infra/environment/font-installer.js"
import { ErrorComponent } from "../components/error-boundary.js"
import { createTuiErrorReports } from "../modules.js"
import { setExitHandler, setRendererHandoff } from "../terminal/exit.js"
import { releaseHandoffScreen } from "../terminal/handoff-screen.js"
import { ownedCommandRunner } from "../../infra/owned-command.js"
import { runDaemonizingCommand } from "../../infra/supervision/persistent/daemonizing-command.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import { createClipboard } from "../terminal/clipboard.js"
import { createTerminalOutput, type TerminalOutput } from "../terminal/terminal-output.js"
import type { TerminalFeed } from "./terminal/terminal-chats.js"
import type { AccountProjects } from "../../protocol/client/projects/account-projects-reader.js"
import { createTerminalProjects, type ProjectConnection } from "./terminal/terminal-projects.js"


/** Resolved bootstrap inputs for the TUI. Ordinary settings come from RuntimeConfigView. */
export interface TUIOptions {
  mode: "dark" | "light"
  /** The project that this terminal opens first. */
  project: ProjectConnection
  /** Connects another project of this machine by its id. Absent for a
   *  terminal on another machine, which shows one project. */
  connect?: ((id: string, restore?: boolean) => ProjectConnection) | undefined
  /** The feed of every known project of this machine and its chats. Absent for
   *  a terminal on another machine. */
  feed?: TerminalFeed | undefined
  /** Every project of this machine and the acts on them. Absent for a terminal
   *  on another machine. */
  accountProjects?: AccountProjects | undefined
  /** Startup-selected account data root every account-global path derives from. */
  userDataRoot: string
  /** Account home `userDataRoot` was derived from. */
  accountHome: string

  appVersion: string
  /** Launch authority of this command. Every process the TUI starts - the
   *  clipboard tools, the browser handoff, the font-cache refresh, a credential
   *  helper - is launched into it and ends with it. */
  launcher: LauncherScope
  /** The place a predecessor terminal handed this one (ARCH-DISTRIBUTION-031). */
  launchState?: LaunchState
  requestedSession?: RequestedSession
  timeline?: ReturnType<typeof createStartupTimeline>
}

/**
 * Start the Flywheel TUI.
 *
 * @public
 * `tui/shell/launcher.ts` loads this module via `await import("./app")` so OpenTUI's preload hook can
 * register before SolidJS renders; a static import would pull in the JSX runtime too early.
 * Knip cannot trace dynamic imports; this export is not dead.
 */
export async function startTUI(options: TUIOptions): Promise<void> {
  startupTrace("tui app startTUI entered")
  const endShellImport = options.timeline?.begin("client.shell_import")
  // Lazy import the shell to ensure OpenTUI preload has registered
  let shell: typeof import("./terminal/terminal-shell")
  try {
    shell = await import("./terminal/terminal-shell")
    endShellImport?.()
  } catch (error) {
    endShellImport?.("failed")
    throw error
  }
  const { TerminalShell } = shell
  const endFirstFrame = options.timeline?.begin("client.first_frame")
  startupTrace("flywheel shell imported")

  // One clipboard for this TUI: the console overlay, the crash screen, and the
  // shell all copy through the same owned commands.
  const clipboard = createClipboard(ownedCommandRunner(options.launcher), runDaemonizingCommand)
  const output = createTerminalOutput()
  const stdout = output.rendererConfig.stdout ?? process.stdout
  const nativeSession = new NativeSession(stdout)
  let attachedRenderer: CliRenderer | undefined

  return new Promise<void>((resolve, reject) => {
    let exiting = false
    const releaseTerminal = Log.holdTerminal()
    const onExit = () => {
      exiting = true
      releaseTerminal()
      options.timeline?.finish("incomplete")
      resolve()
    }
    const onFirstFrame = (): void => {
      endFirstFrame?.()
      options.timeline?.foregroundReady()
      const endWarm = options.timeline?.begin("client.background_warm")
      void options.project.appService.dispatch({ type: "background.warm" }).then(() => {
        endWarm?.()
        options.timeline?.finish()
      }).catch((err) => {
        endWarm?.("failed")
        options.timeline?.finish("failed", err)
        if (!exiting) startupTrace(`background warm failed: ${errorMessage(err)}`)
      })
    }

    render(
      () => {
        attachedRenderer = useRenderer()
        const projects = createTerminalProjects({ first: options.project, connect: options.connect, handed: options.launchState, requested: options.requestedSession })
        const settingsOperations = { getFontStatus, installBundledFont, fontInstallSummary }
        return (
        <ExitProvider onExit={onExit} onFirstFrame={onFirstFrame} output={output}>
          <TerminalSizeProvider>
          <ToastProvider>
            <TickPoolProvider>
              <ThemeProvider mode={options.mode} config={projects.config} renderer={useRenderer()}>
                <ErrorBoundary fallback={(error) => {
                  Log.create({ service: "tui-renderer" }).error("renderer failed", { error })
                  const renderer = useRenderer()
                  const handleExit = () => {
                    if (!renderer.isDestroyed) {
                      renderer.resetTerminalBgColor()
                      renderer.setTerminalTitle("")
                    }
                    renderer.destroy()
                  }
                  return <ErrorComponent error={error} onExit={handleExit} clipboard={clipboard} appService={(projects.front() ?? options.project).appService} appVersion={options.appVersion} sessionId={projects.front()?.view()?.signals.foregroundId()} createReports={createTuiErrorReports} />
                }}>
                  <KeymapProvider config={projects.config}>
                  <QuestionInputProvider>
                    <ModalProvider>
                      <TerminalShell projects={projects} feed={options.feed} accountProjects={options.accountProjects} terminalWriter={nativeSession} directories={{ userDataRoot: options.userDataRoot, accountHome: options.accountHome }} appVersion={options.appVersion} launcher={options.launcher} clipboard={clipboard} settingsOperations={settingsOperations} />
                    </ModalProvider>
                  </QuestionInputProvider>
                  </KeymapProvider>
                </ErrorBoundary>
              </ThemeProvider>
            </TickPoolProvider>
          </ToastProvider>
          </TerminalSizeProvider>
        </ExitProvider>
        )
      },
      {
        // Matched to the intake's 16ms frame batch (the one pacing authority):
        // at 30fps half the coalesced reactive work never reached a painted
        // frame (the frame scheduler pairs its 16ms batch with 60fps the same way).
        targetFps: 60,
        gatherStats: false,
        exitOnCtrlC: false,
        autoFocus: true,
        openConsoleOnError: false,
        ...output.rendererConfig,
        stdout,
        nativeSession,
        consoleOptions: {
          keyBindings: [{ name: "y", ctrl: true, action: "copy-selection" }],
          onCopySelection: (text) => {
            void clipboard.copy(text)
          },
        },
      },
    ).catch((error: unknown) => {
      if (attachedRenderer) attachedRenderer.destroy()
      else nativeSession.dispose()
      releaseTerminal()
      reject(error)
    })
    startupTrace("opentui render returned")
  })
}

function ExitProvider(props: ParentProps<{ onExit: () => void; onFirstFrame: () => void; output: TerminalOutput }>) {
  const renderer = useRenderer()
  releaseHandoffScreen()
  // eslint-disable-next-line solid/reactivity -- output is a static value from the composition root, never changes
  const output = props.output
  onCleanup(output.attach(renderer))
  // eslint-disable-next-line solid/reactivity -- onFirstFrame is a static callback from the composition root, never changes
  const onFirstFrame = props.onFirstFrame
  let sampleAt = performance.now()
  if (renderProbeEnabled()) {
    renderer.setGatherStats(true)
    onCleanup(() => {
      probeDrain()
    })
  }
  let tracedFirstFrame = false
  renderer.on("frame", () => {
    renderProbeFrame()
    if (renderProbeEnabled() && performance.now() - sampleAt >= 1_000) {
      sampleAt = performance.now()
      const { counters, gauges } = probeDrain()
      DebugLog.record({
        type: "render.frame.summary",
        payload: { counters, gauges, renderer: renderer.getStats() },
      })
      renderer.resetStats()
    }
    if (tracedFirstFrame) return
    tracedFirstFrame = true
    startupTrace("opentui first frame")
    onFirstFrame()
  })

  // eslint-disable-next-line solid/reactivity -- onExit is a static callback from the composition root, never changes
  const onExit = props.onExit
  // Output failure can destroy the renderer without an explicit exit. Stream
  // restoration, including a failed restoration, settles before the CLI exits.
  void renderer.closed.then(onExit, error => {
    Log.create({ service: "tui-renderer" }).error("terminal restoration failed", { error: errorMessage(error) })
    onExit()
  })
  setExitHandler(() => {
    if (!renderer.isDestroyed) {
      renderer.resetTerminalBgColor()
      renderer.setTerminalTitle("")
    }
    renderer.destroy()
  })
  // A terminal that follows the serving build hands the tty over with the
  // frame in flight finished and every mode restored, and takes it back if
  // the successor cannot start (ARCH-RUNTIME-036).
  setRendererHandoff({
    suspend: async (beforeRestore) => {
      await renderer.idle()
      beforeRestore?.()
      await renderer.suspend()
    },
    resume: async () => { await renderer.resume() },
    destroy: async () => {
      renderer.destroy()
      await renderer.closed
    },
    discard: () => { renderer.destroy() },
  })
  onCleanup(() => { setRendererHandoff(null) })

  // eslint-disable-next-line solid/reactivity -- children is the static component tree, accessed in JSX return position
  return props.children
}
