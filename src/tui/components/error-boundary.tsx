/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { BOLD } from "@tui/terminal/text-attributes"
import { createSignal, For, Show } from "solid-js"
import type { RuntimeClient } from "../../protocol/runtime/app-service-types.js"
import type { TuiErrorReport, TuiErrorReportProps } from "../tui-module.js"
import { Button } from "./controls/button.js"
import { copyNotice, type Clipboard, type CopyOutcome } from "../terminal/clipboard.js"

interface ErrorComponentProps {
  error: Error
  onExit: () => void
  /** The TUI's clipboard, so the crash screen copies through the same owned
   *  commands the running shell does. */
  clipboard: Clipboard
  appService: Pick<RuntimeClient, "dispatch">
  appVersion: string
  sessionId?: string
  /** The project whose view failed, when the rest of the terminal still
   *  works. Absent when the whole terminal failed. */
  project?: {
    readonly name: string
    readonly reopen: () => void
    /** Whether another project has a tab, which the failure left working. */
    readonly othersWork: () => boolean
  }
  /** Builds the crash reports of the installed modules, so this screen
   *  depends on no module registry. */
  createReports: (props: TuiErrorReportProps) => readonly TuiErrorReport[]
}

export function ErrorComponent(props: ErrorComponentProps) {
  const { theme } = useTheme()
  const [copied, setCopied] = createSignal<CopyOutcome>()
  // eslint-disable-next-line solid/reactivity -- createReports is a static factory from the composition root; the reports read the other props through getters
  const reports = props.createReports({
    get client() { return props.appService },
    get error() { return props.error },
    get version() { return props.appVersion },
    get sessionId() { return props.sessionId },
  })

  const copyError = async () => {
    const errorText = reports.length > 0
      ? reports.map((report) => report.copyText()).join("\n\n")
      : `Flywheel Error:\n\n${props.error.stack || props.error.message}`
    setCopied(await props.clipboard.copy(errorText))
  }

  const handleExit = () => {
    if (props.project === undefined && process.stdout.isTTY) {
      process.stdout.write('\x1b[2J\x1b[H\x1b[?25h')
    }
    props.onExit()
  }

  const remedy = () => {
    if (props.project === undefined) return "Use Exit Now to close this crashed TUI"
    return props.project.othersWork() ? "The tabs of other projects still work" : "Use Open Again to go back to your sessions"
  }

  return (
    <box flexDirection="column" flexGrow={1} gap={1} padding={2}>
      <box flexDirection="row" flexShrink={0} gap={2} alignItems="center">
        <text fg={theme.error} attributes={BOLD} flexShrink={0}>{props.project ? `${props.project.name} stopped showing` : "Fatal Error"}</text>
        <Button label="Copy Report" onPress={() => { void copyError() }} />
        <Show when={copied()}>{(outcome) => <text fg={copyNotice(outcome()).variant === "warning" ? theme.warning : theme.textMuted}>{copyNotice(outcome(), "report").message}</text>}</Show>
      </box>
      <For each={reports}>{(report) => <>
        <Show when={report.status()}>{(status) => <text fg={report.failed() ? theme.error : theme.textMuted} flexShrink={0}>{status()}</text>}</Show>
        <Show when={report.question()}>{(question) => <box flexDirection="column" flexShrink={0} gap={1}>
          <text fg={theme.text} flexShrink={0}>{question()}</text>
          <box flexDirection="row" flexShrink={0} gap={2}>
            <Button label="Send reports" disabled={report.busy()} onPress={() => { report.answer(true) }} />
            <Button label="Don't send" disabled={report.busy()} onPress={() => { report.answer(false) }} />
          </box>
        </box>}</Show>
      </>}</For>
      <box flexDirection="row" flexShrink={0} gap={2}>
        <text fg={theme.textMuted} flexShrink={0}>{remedy()}</text>
        <Show when={props.project}>{(project) => <Button label="Open Again" onPress={() => project().reopen()} />}</Show>
        <Button label="Exit Now" onPress={handleExit} />
      </box>
      <box height={1} />
      {/* The rows above never shrink, and a zero basis gives the stack trace only
          the rows left over. Otherwise a short terminal makes Yoga shrink the
          status and label rows to zero rows, which draw nothing. */}
      <scrollbox flexGrow={1} flexBasis={0}>
        <text fg={theme.textMuted}>{props.error.stack || props.error.message}</text>
      </scrollbox>
    </box>
  )
}
