import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, Index, on, onCleanup, Show, untrack, type JSX } from "solid-js"
import { formatClock, formatDateTime } from "../../../../src/protocol/client/format.js"
import { CLOUD_AGENTS_COMMAND_NAME, cloudAgentsDomain } from "../../../../src/protocol/modules/cloud-agents.js"
import { type CloudAgentsAction, cloudAgentsCountsTime, type CloudAgentsItem, cloudAgentsRows, cloudAgentsScreen, cloudAgentsStart } from "../../../../src/protocol/modules/cloud-agents/surface.js"
import { type CloudAgentsSurfaceDriver, driveCloudAgentsSurface } from "../../../../src/protocol/modules/cloud-agents/surface-driver.js"
import { useClient } from "../../app/client-context.js"
import { SettingRow, SheetSegment, SheetSwitch } from "../../app/sheets/controls.js"
import { Sheet, SheetLoading, SheetRow } from "../../app/sheets/sheet.js"
import { copyText } from "../../app/transcript/reading/copy.js"
import { pageDomainReader } from "../../client/domains/module-domain-views.js"
import { describeFailure } from "../../client/format/failure-message.js"
import "./sheet.css"

/** Cloud agents on the desktop web, the phone, and the editor. The shared driver holds what the sheet shows, and this
 *  draws it. The argument is that of the command that opened it. */
export function CloudAgentsSheet(props: { readonly argument?: string }) {
  const client = useClient()
  const [now, setNow] = createSignal(Date.now())
  const read = pageDomainReader(client.state)
  const view = createMemo(() => read(cloudAgentsDomain) ?? undefined)
  const argument = untrack(() => props.argument)
  const [state, setState] = createSignal(cloudAgentsStart(argument, untrack(view)))
  let content: HTMLDivElement | undefined

  const driver = driveCloudAgentsSurface({
    argument, view, client: client.connection, show: setState,
    copy: (text, subject) => {
      void copyText(text).then((copied) => {
        if (copied) client.report("info", `${subject === "command" ? "Command" : "Policy"} copied.`)
        else client.report("warning", `Could not copy the ${subject}. Select the text to copy it.`)
      })
    },
    failure: (cause) => `Flywheel could not do that: ${describeFailure(cause)}.`,
  })
  onCleanup(driver.close)
  createEffect(on(view, () => { setNow(Date.now()); driver.viewChanged() }))
  const counts = createMemo(() => { const current = view(); return current !== undefined && cloudAgentsCountsTime(current) })
  createEffect(on(counts, (counting) => {
    if (!counting) return
    const ticker = setInterval(() => { setNow(Date.now()) }, 1_000)
    onCleanup(() => { clearInterval(ticker) })
  }))

  // The runtime opens the browser of its own computer, which a page that comes through the relay is not at.
  const opensBrowser = client.host.capabilities.remote === undefined
  const screen = createMemo(() => { const current = view(); return current && cloudAgentsScreen(current, state(), { now: now(), formatClock, formatDateTime, opensBrowser }) })
  const page = createMemo(() => screen()?.page)
  const rows = createMemo(() => cloudAgentsRows(screen()?.items ?? []))
  // When the focused action goes away, keep Escape working by focusing Back or Close in the sheet header.
  const controls = createMemo(() => screen()?.items.flatMap(({ kind, id }) => kind === "action" || kind === "switch" ? [id] : []).join(" ") ?? "")
  createEffect(on(controls, () => {
    const sheet = content?.closest("[role=dialog]")
    if (sheet && sheet.ownerDocument.activeElement === sheet.ownerDocument.body) sheet.querySelector("button")?.focus({ preventScroll: true })
  }, { defer: true }))
  const back = createMemo(() => screen()?.back !== undefined)
  const goBack = () => { const to = screen()?.back; if (to !== undefined) driver.act("back", to) }

  return (
    // The full height holds the sheet still while what a page reads arrives. The short first page reads nothing.
    <Sheet title={screen()?.title ?? CLOUD_AGENTS_COMMAND_NAME} onClose={client.closeSheet} onBack={back() ? goBack : undefined} place={page()} fill={page() !== undefined && page() !== "intro"} contentRef={(element) => { content = element }}>
      <Show when={screen()} fallback={<SheetLoading />}>
        <div class="cloud-agents">
          <Key each={rows()} by="key">{(row) => <>
            <Show when={row().actions}>{(actions) =>
              <div class="cloud-agents-actions">
                <Key each={actions()} by="id">{(action) => <ActionButton action={action()} driver={driver} />}</Key>
              </div>
            }</Show>
            <Show when={row().item}>{(item) => <ItemView item={item()} driver={driver} />}</Show>
          </>}</Key>
        </div>
      </Show>
    </Sheet>
  )
}

const LOOK = { primary: "primary", plain: "secondary", danger: "danger" } as const

function ActionButton(props: { readonly action: CloudAgentsAction; readonly driver: CloudAgentsSurfaceDriver }) {
  return <button class={LOOK[props.action.look]} aria-busy={props.action.working || undefined} onClick={() => { props.driver.act(props.action.id, props.action.act) }}>{props.action.label}</button>
}

type Shown<Kind extends CloudAgentsItem["kind"]> = Extract<CloudAgentsItem, { readonly kind: Kind }>

/** The row's key holds the kind, so the element of a row never changes with its state. */
function ItemView(props: { readonly item: Exclude<CloudAgentsItem, CloudAgentsAction>; readonly driver: CloudAgentsSurfaceDriver }): JSX.Element {
  const as = <Kind extends CloudAgentsItem["kind"]>(kind: Kind): Shown<Kind> | undefined => isKind(props.item, kind) ? props.item : undefined
  return <>
    <Show when={as("heading")}>{(item) => <div class="sheet-section">{item().text}</div>}</Show>
    <Show when={as("text")}>{(item) => <p class={`cloud-agents-text tone-${item().tone ?? "plain"}`} role={item().tone === "error" ? "alert" : undefined}>{item().text}</p>}</Show>
    <Show when={as("list")}>{(item) => <ul class="cloud-agents-list"><Index each={item().entries}>{(entry) => <li>{entry()}</li>}</Index></ul>}</Show>
    <Show when={as("block")}>{(item) => <pre class="cloud-agents-block" tabIndex={0}>{item().text}</pre>}</Show>
    <Show when={as("fact")}>{(item) => <SheetRow label={item().label} value={item().value} detail={item().detail} tone={item().tone === "error" ? "error" : undefined} />}</Show>
    <Show when={as("disclosure")}>{(item) => <SheetRow label={item().label} value={item().value} expanded={item().open} onClick={() => { props.driver.act(item().id, item().act) }} />}</Show>
    <Show when={as("choice")}>{(item) => <SettingRow label={item().label}>
      <SheetSegment picker={item().id !== "scope"} label={item().label} value={item().value ?? item().placeholder} options={item().options.map((value) => ({ value, label: value }))} onChange={(value) => { props.driver.choose(item().id, value) }} />
    </SettingRow>}</Show>
    <Show when={as("switch")}>{(item) => <SettingRow label={item().label} detail={item().detail}>
      <SheetSwitch label={item().label} on={item().on} working={item().working} onChange={() => { props.driver.act(item().id, item().act) }} />
    </SettingRow>}</Show>
  </>
}

function isKind<Kind extends CloudAgentsItem["kind"]>(item: CloudAgentsItem, kind: Kind): item is Shown<Kind> {
  return item.kind === kind
}
