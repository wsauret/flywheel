import { createMemo, Show, type Accessor } from "solid-js"
import { personShellCommand } from "../../../../../src/protocol/client/chat/person-shell.js"
import { personShellProblem } from "../../../../../src/protocol/session/person-shell-command.js"
import { actionKey } from "../../../client/action-key.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { useClient } from "../../client-context.js"
import { ShellDirectory } from "../../transcript/blocks/text/person-shell.js"

const CONNECTING = "Waiting for the project to connect."

/** Only the literal text in the field can become a command. Neither adoption nor a publication submits it. */
export function createShellInput(options: {
  draft: Accessor<string>
  edit: (text: string) => void
  field: Accessor<HTMLTextAreaElement | undefined>
  files: Accessor<boolean>
  fileRefused: Accessor<boolean>
  otherInput: Accessor<boolean>
  accepted: (sessionId: string, text: string) => void
  focusKey: (action: string) => string
}) {
  const client = useClient()
  const state = client.state
  const command = createMemo(() => personShellCommand(options.draft()))
  const active = createMemo(() => command() !== undefined)
  const busy = () => client.actions.working(actionKey("bash.run"))
  const problem = createMemo(() => {
    const text = command()
    if (text === undefined) return
    const frame = state()
    if (options.otherInput() || (frame.sessionId !== undefined && summaryOf(frame, frame.sessionId)?.kind !== "chat")) return "Open a session to run commands."
    if (frame.health.kind !== "healthy" || !frame.windowCurrent || !frame.projectRoot || !frame.projectShell || !frame.settings) return CONNECTING
    if (!frame.settings.moduleIds.includes("bash")) return "Shell commands are turned off in Settings."
    if (options.files()) return "Remove attachments to run a command."
    if (options.fileRefused()) return "A file could not be added. Edit the command before running it."
    return personShellProblem(text)
  })
  /** A reconnect passes by itself. Once the line names where the command runs, the reason stands on the Run button, so no
   *  row comes and goes under the person's text. */
  const connecting = () => problem() === CONNECTING && state().projectRoot !== undefined && state().projectShell !== undefined
  const back = () => {
    const field = options.field()
    const text = command()
    if (!field || text === undefined) return
    const { selectionStart, selectionEnd, selectionDirection } = field
    // Keep the separator before a shell negation so it cannot become a fresh launch prefix.
    const message = personShellCommand(text) === undefined ? text : ` ${text}`
    const removed = options.draft().length - message.length
    options.edit(message)
    field.focus()
    field.setSelectionRange(Math.max(0, selectionStart - removed), Math.max(0, selectionEnd - removed), selectionDirection)
  }
  const run = () => {
    const text = command()
    if (text === undefined || busy() || problem()) return
    const draft = options.draft()
    options.edit(draft)
    void client.actions.runShell(state().sessionId, text).then(id => {
      if (id !== undefined && !client.signal.aborted) options.accepted(id, draft)
    })
  }
  return {
    active, back, run,
    target: () => <div class="composer-target" role="status">
      <div class="composer-directory">
        <span><strong>{state().projectShell ?? "Shell"}</strong><Show when={state().projectRoot}> · Run in </Show></span>
        <Show when={state().projectRoot}>{path => <ShellDirectory path={path()} />}</Show>
      </div>
      <Show when={state().executionCwd !== state().projectRoot && state().executionCwd}>
        {path => <div class="composer-directory composer-agent-path"><span>Agent in </span><ShellDirectory path={path()} /></div>}
      </Show>
      <Show when={!connecting() && problem()}>{reason => <div>{reason()}</div>}</Show>
    </div>,
    backButton: () => <button type="button" class="composer-back" data-input-focus={options.focusKey("chat")}
      aria-label="Back to session" aria-keyshortcuts="Escape" onClick={back}>Back to session<kbd>Esc</kbd></button>,
    runButton: () => <button type="button" class="composer-send composer-run" data-input-focus={options.focusKey("run")}
      aria-label="Run" aria-keyshortcuts="Enter" aria-busy={busy() || undefined}
      title={connecting() ? CONNECTING : undefined} aria-disabled={connecting() || undefined}
      disabled={busy() || (problem() !== undefined && !connecting())} onClick={run}>Run<kbd>Enter</kbd></button>,
  }
}
