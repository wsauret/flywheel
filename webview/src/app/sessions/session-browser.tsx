import { Key } from "@solid-primitives/keyed"
import { batch, createEffect, createMemo, createSignal, For, on, Show } from "solid-js"
import { PROJECT_COLORS } from "../../../../src/protocol/settings/project-colors.js"
import { refusalStands } from "../../../../src/protocol/runtime/app-service-types.js"
import { createAccountGroups } from "./rows/account-items.js"
import type { FeedProjectChats } from "../../../../src/protocol/client/session/account-feed-reader.js"
import type { SessionListActions } from "./rows/session-rows.js"
import { openProject, projectActions } from "./session-actions.js"
import { actionKey } from "../../client/action-key.js"
import { useClient } from "../client-context.js"
import { Icon, ICONS } from "../controls/icons.js"
import { Sheet, SheetRow } from "../sheets/sheet.js"
import { PlacementButton } from "./placement-button.js"

export type SessionBrowser = ReturnType<typeof useSessionBrowser>

/** An older feed leaves the label in its ordinary foreground. */
export function projectColor(slot: number | undefined) {
  return slot === undefined ? undefined : { color: `var(--fw-project-${slot})` }
}

const colorKey = (id: string) => actionKey("setting", "project-color", id)

function stateOf(project: FeedProjectChats) {
  switch (project.state.kind) {
    case "open": return undefined
    case "asleep": return "Asleep"
    case "closing": return "Closing"
    case "starting": return "Starting"
    case "held": return "In use elsewhere"
    case "failed": return "Unavailable"
  }
}

/** Scope, filter and return position belong to the mounted list, not the feed. */
export function useSessionBrowser(newLocal: () => void) {
  const client = useClient()
  const account = client.account
  const attached = createMemo(() => client.state().stage !== "starting" && !refusalStands(client.state().health))
  const local = () => attached() ? account?.host.projectId : undefined
  const loading = () => account?.projects().length === 0
  const [filter, setFilter] = createSignal("")
  const current = Symbol("current project")
  const [selected, setScope] = createSignal<string | typeof current>()
  const scope = () => {
    const project = selected()
    return project === current ? account?.host.projectId : project
  }
  const [picker, setPicker] = createSignal<"new" | "search" | { project: string }>()
  const groups = createAccountGroups(account, local)
  const projects = createMemo(() => groups()?.projects.map(group => group.project) ?? [])
  const scoped = createMemo(() => projects().find(project => project.id === scope()))
  const title = () => scoped()?.label ?? account?.host.machineName
  const subtitle = () => {
    if (loading()) return "Loading projects..."
    const count = scoped()?.listedCount ?? projects().length
    return `${count} ${scoped() ? "session" : "project"}${count === 1 ? "" : "s"}`
  }
  const searchLabel = () => scoped() ? "Search this project" : "Search sessions"
  const localVisible = () => !account || (local() !== undefined && (!scope() || scope() === local()))
  let scrollTop = 0
  let scroller: HTMLElement | null = null
  let search!: HTMLInputElement
  let backButton: HTMLButtonElement | undefined
  const more = new Map<string, HTMLButtonElement>()
  const viewAll = (project: string, button: HTMLElement) => {
    scroller = button.closest<HTMLElement>(".rail-list, .sheet-body")
    scrollTop = scroller?.scrollTop ?? 0
    setScope(project)
    if (scroller) scroller.scrollTop = 0
    const target = backButton ?? search
    target.focus({ preventScroll: true })
  }
  const back = () => {
    const from = scope()
    batch(() => { setFilter(""); setScope(undefined) })
    if (scroller) scroller.scrollTop = scrollTop
    const target = (from ? more.get(from) : undefined) ?? search
    target.focus({ preventScroll: true })
  }
  const searchAll = () => {
    setScope(undefined)
    if (scroller) scroller.scrollTop = 0
    search.focus({ preventScroll: true })
  }
  const start = (id: string | undefined) => {
    if (!account || (id && id === local())) newLocal()
    else if (id) openProject(client, id, { kind: "new" })
    else setPicker("new")
  }
  const messages = () => {
    const id = scope()
    if (id) openProject(client, id, { kind: "search", query: filter() })
    else setPicker("search")
  }
  const forget = async (project: FeedProjectChats) => {
    if (!account) return
    try {
      const result = await account.host.forget(project.id)
      if (client.signal.aborted) return
      if (result === "in-use") client.report("warning", `${project.label} is in use. Close it before removing it from the list.`)
      else client.report("info", `${project.label} removed from the list. Open it again to bring it back.`)
    } catch {
      if (!client.signal.aborted) client.report("warning", "Could not remove this project from the list. Try again.")
    }
  }
  function Picker() {
    const dismiss = () => setPicker(undefined)
    return <Show when={picker()} keyed>{kind => {
      if (typeof kind === "object") {
        const id = kind.project
        const target = createMemo(() => projects().find(project => project.id === id))
        const choose = (slot: number) => {
          dismiss()
          void client.actions.run(colorKey(id), () => account!.host.setProjectColor!(id, slot), () => {
            if (!client.signal.aborted) client.report("warning", "Could not change the project color. Try again.")
          })
        }
        return <Show when={target()}>{project =>
          <Sheet title={`Color for ${project().label}`} onClose={dismiss}>
            <For each={PROJECT_COLORS}>{(name, slot) =>
              <SheetRow label={<span style={projectColor(slot())}>{name}</span>} value={slot() === project().colorSlot ? "Current" : undefined}
                onClick={() => choose(slot())} />
            }</For>
          </Sheet>
        }</Show>
      }
      return <Sheet title={kind === "new" ? "New session" : "Search messages"} onClose={dismiss}>
        <div class="session-group-label">{kind === "new" ? "Start in" : "Search in"}</div>
        <Show when={loading()}><div class="session-list-empty">Loading projects...</div></Show>
        <Key each={projects().filter(p => kind === "new" || p.id !== local())} by="id">{project =>
          <SheetRow label={<span style={projectColor(project().colorSlot)}>{project().label}</span>} value={stateOf(project())} disabled={project().state.kind === "held"} onClick={() => {
            const id = project().id
            dismiss()
            if (kind === "new") start(id)
            else openProject(client, id, { kind: "search", query: filter() })
          }} />
        }</Key>
      </Sheet>
    }}</Show>
  }
  function Title(props: { class?: string }) {
    return <span class={props.class} style={projectColor(scoped()?.colorSlot)}>{title()}</span>
  }
  function Heading() {
    return <Show when={scope()} fallback={<PlacementButton title={title()} subtitle={account && subtitle()} />}>
      <button ref={node => { backButton = node }} class="ghost toolbar-back" title="All projects" aria-label="All projects" onClick={back}><Icon path={ICONS.chevronLeft} /></button>
      <span class="toolbar-heading">
        <span class="toolbar-title"><Title class="toolbar-title-text" /></span>
        <span class="toolbar-subtitle">{subtitle()}</span>
      </span>
    </Show>
  }
  function NewButton(props: { project?: FeedProjectChats }) {
    const project = () => props.project ?? scoped()
    const id = () => project()?.id ?? scope()
    const name = () => project() ? `New session in ${project()?.label}` : "New session"
    const busy = () => (id() !== undefined && account?.opening() === id()) || (id() === local() && client.actions.working(actionKey("new-chat")))
    return <button class="ghost" classList={{ "session-new": !!account }} title={name()} aria-label={name()} disabled={project()?.state.kind === "held" || loading()}
      aria-busy={busy() || undefined}
      onClick={() => start(id())}><Icon path={ICONS.plus} /></button>
  }
  function Search(props: { sheet?: boolean; autofocus?: boolean }) {
    if (account) createEffect(on(() => local() && (props.sheet || client.stack?.screen() === "sessions"), visible => {
      if (!visible) return
      const query = account.search()
      if (query === undefined) return
      account.setSearch(undefined)
      setScope(current)
      setFilter(query)
    }))
    return <input ref={node => { search = node }} class={props.sheet ? "sheet-search" : undefined} type="search" placeholder={searchLabel()} aria-label={searchLabel()}
      value={filter()} onInput={event => setFilter(event.currentTarget.value)} data-autofocus={props.autofocus || undefined} />
  }
  return {
    get account() { return loading() && local() ? undefined : account },
    get local() { return local() },
    localVisible, loading, groups, scope, title, subtitle, filter, viewAll, back, searchAll, messages, forget, more,
    chooseColor: account?.host.setProjectColor && ((project: string) => setPicker({ project })),
    changingColor: (id: string) => client.actions.working(colorKey(id)),
    focusSearch: () => search.focus({ preventScroll: true }),
    actionsFor: (actions: SessionListActions, id: string) => projectActions(client, actions, id),
    previewSize: createMemo(() => client.state().settings?.sessionListPreview),
    Title, Heading, Search, Picker, NewButton,
  }
}

export function ProjectHeading(props: { browser: SessionBrowser; project: FeedProjectChats }) {
  const project = () => props.project
  const [busy, setBusy] = createSignal(false)
  const removable = () => !project().attended && (project().state.kind === "asleep" || project().state.kind === "failed")
  const note = () => {
    if (project().chats.kind === "unreadable") return "Sessions unavailable."
    if (project().listedCount || project().state.kind === "failed" || project().state.kind === "held") return undefined
    return project().chats.kind === "reading" ? "Reading sessions..." : "No sessions yet."
  }
  const NewButton = props.browser.NewButton
  const changing = () => props.browser.changingColor(project().id)
  return <>
    <div class="session-project">
      <Show when={props.browser.chooseColor} fallback={<span class="session-project-name" style={projectColor(project().colorSlot)} title={project().label}>{project().label}</span>}>
        {choose => <button class="session-project-name" style={projectColor(project().colorSlot)}
          aria-label={`Change color for ${project().label}`} title={`Change color for ${project().label}`} aria-haspopup="dialog"
          aria-busy={changing() || undefined} aria-disabled={changing() || undefined}
          onClick={() => { if (!changing()) choose()(project().id) }}>{project().label}</button>}
      </Show>
      <Show when={stateOf(project())}>{state => <span class="session-project-state">{state()}</span>}</Show>
      <Show when={removable()}>
        <button class="ghost" title="Remove from list" aria-label={`Remove ${project().label} from list`} disabled={busy()} aria-busy={busy() || undefined}
          onClick={async event => {
            if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) props.browser.focusSearch()
            setBusy(true)
            await props.browser.forget(project())
            setBusy(false)
          }}><Icon path={ICONS.close} /></button>
      </Show>
      <NewButton project={project()} />
    </div>
    <Show when={note()}>{line => <div class="session-project-note">{line()}</div>}</Show>
  </>
}
