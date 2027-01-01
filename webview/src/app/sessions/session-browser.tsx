import { projectInUse } from "../../../../src/protocol/runtime/project-holder.js"
import { Key } from "@solid-primitives/keyed"
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { ADD_PROJECT_COPY, type ProjectOffers } from "../../../../src/protocol/client/projects/add-project.js"
import { PROJECT_COLORS } from "../../../../src/protocol/settings/project-colors.js"
import { arriving, hold, IDLE, newestAttempt } from "../../../../src/protocol/runtime/reading.js"
import { refusalStands } from "../../../../src/protocol/runtime/app-service-types.js"
import { createAccountGroups } from "./rows/account-items.js"
import type { FeedProjectChats } from "../../../../src/protocol/client/session/account-feed-reader.js"
import type { SessionListActions } from "./rows/session-rows.js"
import { openProject, projectActions } from "./session-actions.js"
import { actionKey } from "../../client/action-key.js"
import { useClient } from "../client-context.js"
import { Icon, ICONS } from "../controls/icons.js"
import { ReadingView, Sheet, SheetRow } from "../sheets/sheet.js"
import { machineTitle } from "./placement/machine-title.js"
import { PlacementButton } from "./placement/placement-button.js"
import { ProjectChip } from "./project-chip.js"

export type SessionBrowser = ReturnType<typeof useSessionBrowser>

/** What the search's keys reach in the mounted list. */
interface ListedRows {
  /** The rows of sessions, in the order that they show. */
  readonly rows: () => readonly HTMLElement[]
  /** Whether the first row answers the words in the search now, not those before them. */
  readonly answered: () => boolean
}

const colorKey = (id: string) => actionKey("setting", "project-color", id)

/** Nothing here can fail, because the list states a failed read of the projects or of the messages. */
const NO_RETRY = () => {}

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
  /** The project whose own catalog this list shows. A refused connection still shows it; its rows then act through the
   *  project switch, as `attached` says. */
  const local = () => client.state().stage !== "starting" ? account?.host.projectId : undefined
  const attachedId = () => attached() ? local() : undefined
  const loading = () => account?.projects().length === 0
  const [filter, setFilter] = createSignal("")
  const current = Symbol("current project")
  const [selected, setScope] = createSignal<string | typeof current>()
  const scope = () => {
    const project = selected()
    return project === current ? account?.host.projectId : project
  }
  const [picker, setPicker] = createSignal<"new" | "search" | { project: string }>()
  const groups = createAccountGroups(account, local, client.state)
  const projects = createMemo(() => groups()?.projects.map(group => group.project) ?? [])
  const scoped = createMemo(() => projects().find(project => project.id === scope()))
  // Presence can disappear while the page is open. Keep its query and rows;
  // the machine checks admission again on each request.
  const [page, setPage] = createSignal<{ offers: ProjectOffers; query: string }>()
  const offers = () => page()?.offers ?? account?.host.projectOffers
  const adding = () => page() !== undefined
  // Read at each use, because a host can answer with a newer name without a signal.
  const machine = () => account && machineTitle(account.host.machineName)
  const title = () => adding() ? ADD_PROJECT_COPY.action : scoped()?.label ?? machine()?.name
  const subtitle = () => {
    if (adding()) return account?.host.machineName
    // The list below says that the projects are read. The line keeps its place in the heading.
    if (loading()) return "Projects"
    const count = scoped()?.listedCount ?? projects().length
    const counted = `${count} ${scoped() ? "session" : "project"}${count === 1 ? "" : "s"}`
    const host = scoped() ? undefined : machine()?.host
    return host === undefined ? counted : `${host}, ${counted}`
  }
  const searchLabel = () => adding() ? ADD_PROJECT_COPY.placeholder(false) : scoped() ? "Search this project" : "Search sessions"
  const localVisible = () => !account || (local() !== undefined && (!scope() || scope() === local()))
  // The attached project's own rows need no heading until the feed names the project.
  const unnamed = createMemo(() => !account || (localVisible() && !account.projects().some(({ id }) => id === local())))
  let scrollTop = 0
  let list!: HTMLElement
  let found: ListedRows | undefined
  let scroller: HTMLElement | null = null
  let search!: HTMLInputElement
  let backButton: HTMLButtonElement | undefined
  let addButton: HTMLButtonElement | undefined
  const more = new Map<string, HTMLButtonElement>()
  const enter = (target: string | ProjectOffers) => {
    scroller = list.closest<HTMLElement>(".rail-list, .sheet-body")
    scrollTop = scroller?.scrollTop ?? 0
    if (typeof target === "string") setScope(target)
    else batch(() => { setPicker(undefined); setPage({ offers: target, query: filter() }) })
    if (scroller) scroller.scrollTop = 0
    const focus = backButton ?? search
    focus.focus({ preventScroll: true })
  }
  const showAdd = () => enter(offers()!)
  const added = async (id: string, signal: AbortSignal) => {
    if (id !== attachedId()) return openProject(client, id, { kind: "new" }, signal)
    setPage(undefined)
    newLocal()
  }
  const back = () => {
    const from = scope()
    if (adding()) setPage(undefined)
    else batch(() => { setFilter(""); setScope(undefined) })
    if (scroller) scroller.scrollTop = scrollTop
    const target = (from ? more.get(from) : offers() && addButton) ?? search
    target.focus({ preventScroll: true })
  }
  const searchAll = () => {
    setScope(undefined)
    if (scroller) scroller.scrollTop = 0
    search.focus({ preventScroll: true })
  }
  const start = (id: string | undefined) => {
    if (!account || (id && id === attachedId())) newLocal()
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
      if (result === "in-use") client.report("warning", projectInUse(project.label))
      else client.report("info", `${project.label} removed from the list. ${offers() ? ADD_PROJECT_COPY.removed : "Open it again to bring it back."}`)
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
              <SheetRow label={<ProjectChip label={name} slot={slot()} />} value={slot() === project().colorSlot ? "Current" : undefined}
                onClick={() => choose(slot())} />
            }</For>
          </Sheet>
        }</Show>
      }
      return <Sheet title={kind === "new" ? "New session" : "Search messages"} onClose={dismiss}>
        <div class="session-group-label">{kind === "new" ? "Start in" : "Search in"}</div>
        <ReadingView of={loading() && account ? account.reading() : arriving(projects())} what="the projects" remark="session-list-empty" onRetry={() => account?.retry()}>{() => <Key each={projects().filter(p => kind === "new" || p.id !== attachedId())} by="id">{project =>
          <SheetRow label={<ProjectChip label={project().label} slot={project().colorSlot} />} value={stateOf(project())} disabled={project().state.kind === "held"} onClick={() => {
            const id = project().id
            dismiss()
            if (kind === "new") start(id)
            else openProject(client, id, { kind: "search", query: filter() })
          }} />
        }</Key>}</ReadingView>
        <Show when={kind === "new" && offers()}>
          <SheetRow label={<span class="add-choice"><Icon path={ICONS.folderAdd} size={16} />{ADD_PROJECT_COPY.action}</span>} onClick={showAdd} />
        </Show>
      </Sheet>
    }}</Show>
  }
  function Title(props: { class?: string }) {
    return <Show when={!adding() && scoped()} fallback={<span class={props.class}>{title()}</span>}>{project =>
      <ProjectChip class={props.class} label={project().label} slot={project().colorSlot} />
    }</Show>
  }
  function Heading() {
    return <Show when={scope() || adding()} fallback={<PlacementButton title={title()} subtitle={account && subtitle()} />}>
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
    return <Show when={props.project || !adding()}><button class="ghost session-new" title={name()} aria-label={name()} disabled={project()?.state.kind === "held" || loading()}
      aria-busy={busy() || undefined}
      onClick={() => start(id())}><Icon path={ICONS.plus} /></button></Show>
  }
  const onSearchKey = (event: KeyboardEvent) => {
    if (event.isComposing || adding()) return
    const searching = filter().trim().length > 0
    // The rows of an earlier search stay until this one answers.
    const first = searching && !found?.answered() ? undefined : found?.rows()[0]
    if (event.key === "ArrowDown" && first) {
      event.preventDefault()
      first.focus()
    } else if (event.key === "Enter" && searching) {
      event.preventDefault()
      first?.click()
    }
  }
  function Search(props: { sheet?: boolean; autofocus?: boolean }) {
    if (account) createEffect(on(() => attachedId() && (props.sheet || client.stack?.screen() === "sessions"), visible => {
      if (!visible) return
      const query = account.search()
      if (query === undefined) return
      account.setSearch(undefined)
      setScope(current)
      setFilter(query)
    }))
    return <input ref={node => { search = node }} class={props.sheet ? "sheet-search" : undefined} type="search" placeholder={searchLabel()} aria-label={searchLabel()}
      value={page()?.query ?? filter()} onInput={event => {
        const active = page()
        if (active) setPage({ ...active, query: event.currentTarget.value })
        else setFilter(event.currentTarget.value)
      }} onKeyDown={onSearchKey} data-autofocus={props.autofocus || undefined} />
  }
  function AddBar() {
    return <Show when={offers() && !scope() && !adding()}>
      <button ref={node => { addButton = node }} class="add-bar" onClick={showAdd}>
        <Icon path={ICONS.folderAdd} size={18} />
        <span>{ADD_PROJECT_COPY.action}</span>
        <Show when={account?.ready() && projects().length < 2}><small>{ADD_PROJECT_COPY.meaning}</small></Show>
      </button>
    </Show>
  }
  return {
    get offers() { return offers() },
    adding, addQuery: () => page()?.query, added, AddBar,
    listRef: (node: HTMLElement) => { list = node },
    listRows: (rows: ListedRows) => { found = rows },
    get account() { return loading() && local() ? undefined : account },
    get local() { return local() },
    /** Whether actions and searches may use this page's connection. */
    attached,
    projectId: account?.host.projectId,
    /** The read of the machine's projects while it has not answered, or while it keeps failing before each project's
     *  sessions came, and its Retry. A list of one project does not wait for the others. */
    get awaited() { const read = account && !scope() ? newestAttempt(account.reading()) : undefined; return read && hold(IDLE, "projects", read) },
    /** What that read is of, beside the rows of this project that already show. */
    get awaitedProjects() { return local() !== undefined && account?.projects().length !== 1 ? "the other projects" : "the projects" },
    retryProjects: () => account?.retry(),
    localVisible, unnamed, loading, groups, scope, title, subtitle, filter, viewAll: enter, back, searchAll, messages, forget, more,
    chooseColor: account?.host.setProjectColor && ((project: string) => setPicker({ project })),
    changingColor: (id: string) => client.actions.working(colorKey(id)),
    focusSearch: () => search.focus({ preventScroll: true }),
    actionsFor: (actions: SessionListActions, id: string) => projectActions(client, actions, id),
    previewSize: createMemo(() => client.state().settings?.sessionListPreview),
    Title, Heading, Search, Picker, NewButton,
  }
}

export function ProjectHeading(props: { browser: SessionBrowser; project: FeedProjectChats; more?: boolean; gone?: true | undefined }) {
  const project = () => props.project
  const [busy, setBusy] = createSignal(false)
  const removable = () => !project().attended && (project().state.kind === "asleep" || project().state.kind === "failed")
  const note = () => {
    if (project().chats.kind === "unreadable") return arriving("Sessions unavailable.")
    if (project().listedCount || project().state.kind === "failed" || project().state.kind === "held") return undefined
    return arriving(project().chats.kind === "reading" ? undefined : "No sessions yet.")
  }
  const NewButton = props.browser.NewButton
  const changing = () => props.browser.changingColor(project().id)
  // The outline of an asleep project's block is its only visible state, so the name says it to a pointer and a screen reader.
  const asleep = () => project().state.kind === "asleep"
  const spoken = () => asleep() ? `${project().label}, asleep` : project().label
  const Name = () => <ProjectChip label={project().label} slot={project().colorSlot} />
  return <>
    <div class="session-project" classList={{ gone: props.gone }} inert={props.gone} data-state={project().state.kind}>
      <Show when={props.browser.chooseColor} fallback={<span class="session-project-name" title={spoken()}><Name /><Show when={asleep()}><span class="visually-hidden">, asleep</span></Show></span>}>
        {choose => <button class="session-project-name"
          aria-label={`Change color for ${spoken()}`} title={`Change color for ${spoken()}`} aria-haspopup="dialog"
          aria-busy={changing() || undefined} aria-disabled={changing() || undefined}
          onClick={() => { if (!changing()) choose()(project().id) }}><Name /></button>}
      </Show>
      <span class="session-project-rule" aria-hidden="true" />
      <Show when={!asleep() && stateOf(project())}>{state => <span class="session-project-state">{state()}</span>}</Show>
      <Show when={removable()}>
        <button class="ghost" title="Remove from list" aria-label={`Remove ${project().label} from list`} disabled={busy()} aria-busy={busy() || undefined}
          onClick={async event => {
            if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) props.browser.focusSearch()
            setBusy(true)
            await props.browser.forget(project())
            setBusy(false)
          }}><Icon path={ICONS.close} /></button>
      </Show>
      <Show when={props.more}>
        <button class="session-project-all" ref={element => { props.browser.more.set(project().id, element); onCleanup(() => props.browser.more.delete(project().id)) }}
          aria-label={`View all ${project().listedCount} sessions in ${project().label}`}
          onClick={() => props.browser.viewAll(project().id)}>View all {project().listedCount}</button>
      </Show>
      <NewButton project={project()} />
    </div>
    <Show when={note()}>{held => <ReadingView of={held()} what="the sessions" remark="session-project-note" onRetry={NO_RETRY}>{line => <div class="session-project-note">{line()}</div>}</ReadingView>}</Show>
  </>
}
