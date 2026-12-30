import { createMemo, createSignal, Show, type Accessor, type JSX } from "solid-js"
import { personShellStatus } from "../../../../../../src/protocol/client/chat/person-shell.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { Icon, ICONS } from "../../../controls/icons.js"
import { GrowingText } from "../../../controls/growing-text.js"
import { createToolHydration } from "./tool-output.js"
import "../../../../styles/shell-directory.css"

/** Keep the destination visible on a narrow pane. A tap or a key reveals the whole path. */
export function ShellDirectory(props: { path: string }) {
  const [expanded, setExpanded] = createSignal(false)
  return <button type="button" class="shell-directory" aria-expanded={expanded()}
    aria-label={`Directory: ${props.path}`} onClick={() => setExpanded(value => !value)}>
    <span><bdi dir="ltr">{props.path}</bdi></span>
    <Icon path={expanded() ? ICONS.chevronUp : ICONS.chevronDown} size={12} />
  </button>
}

/** Bound the tail before splitting lines. One line can be the entire retained output. */
function outputTail(text: string): string {
  const tail = text.slice(-256).replace(/^[\uDC00-\uDFFF]/u, "")
  return tail.split("\n").slice(tail.endsWith("\n") ? -6 : -5).join("\n")
}

/** The person's command stays readable without opening a tool or a group. */
export function PersonShellRow(props: {
  entry: FrontendToolEntry
  onHydrate: (id: string) => void
  tool: {
    readonly activity: Accessor<{ active: boolean }>
    readonly open: Accessor<boolean>
    readonly expansionPending: Accessor<boolean>
    readonly contentBody: Accessor<string | undefined>
    readonly actions: JSX.Element
    readonly notices: JSX.Element
    activate(): void
  }
}) {
  const running = createMemo(() => props.tool.activity().active)
  const status = createMemo(() => personShellStatus(props.entry, running()))
  const output = createMemo(() => props.tool.contentBody() ?? "")
  const preview = createMemo(() => outputTail(output()))
  const pending = () => props.tool.expansionPending() && !running()
  // The wire carries a bounded tail, so only a deliberate expansion fetches the whole output.
  const hydration = createToolHydration(() => pending() && props.tool.open() ? props.entry : undefined, () => false, props.onHydrate)
  const expandable = () => preview().length < output().length || pending()
  return <div class="block person-shell" data-find-block={blockIdentity(props.entry)}>
    <div class="person-shell-head">
      <strong>{props.entry.presentation.name}</strong>
      <span role="status" classList={{
        success: !running() && props.entry.personShell?.outcome === "completed" && props.entry.exitCode === 0,
        failure: !running() && (props.entry.personShell?.outcome === "failed" || (props.entry.personShell?.outcome === "completed" && (props.entry.exitCode ?? 0) !== 0)),
      }}>{status()}</span>
      {props.tool.actions}
    </div>
    <code class="person-shell-command">{props.entry.presentation.detail}</code>
    <Show when={props.entry.executionCwd}>{path => <ShellDirectory path={path()} />}</Show>
    {props.tool.notices}
    <GrowingText class="person-shell-output" text={props.tool.open() ? output() : preview()} />
    <Show when={expandable()}>
      <button type="button" class="hydrate" aria-expanded={props.tool.open()} data-expansion-pending={pending() || undefined}
        onClick={props.tool.activate}>{props.tool.open() ? "Show less" : "Show all output"}</button>
    </Show>
    <Show when={hydration.retryable()}>
      <button type="button" class="hydrate" onClick={hydration.request}>Retry loading output</button>
    </Show>
  </div>
}
