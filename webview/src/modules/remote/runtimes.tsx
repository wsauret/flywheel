import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { ADD_PROJECT_COPY, type ProjectOffers } from "../../../../src/protocol/client/projects/add-project.js"
import { AddProjectSheet } from "../../app/sessions/rows/add-project.js"
import { lingerNotice } from "../../../../src/protocol/client/copy/process-initiation-copy.js"
import { canCreateProject, creationDetail, creationOn, leavesProject, machineStatus, projectPlacements, projectStatus, type ProjectControl, type RemoteRuntimeSummary } from "../../../../src/protocol/modules/remote/machine-picker.js"
import type { RelayClient } from "../../../../src/protocol/modules/remote/relay-client.js"
import type { Placement } from "../../../../src/protocol/modules/remote/relay-protocol.js"
import type { RemoteHostCapability, RemoteHostSnapshot } from "../../host.js"
import { useClient } from "../../app/client-context.js"
import { actionKey } from "../../client/action-key.js"
import { FORGET_PROJECT_DETAIL } from "./mutation.js"
import { InstallGuide } from "./install-guide.js"
import { Icon, ICONS, Mark } from "../../app/controls/icons.js"
import { Sheet, SheetEmpty } from "../../app/sheets/sheet.js"
import { SheetField } from "../../app/sheets/controls.js"
import "./runtimes.css"

/** The machines this device can reach, and how to add one.
 *
 *  Present only under a host with the `remote` capability: the phone. The
 *  editor has one runtime and no pairing, so it never renders this. The stage
 *  takes the whole surface while nothing is selected or the selected machine is
 *  asleep, because until a runtime answers there is nothing behind it a person
 *  could use; the sheet is the same list reached from the command panel once
 *  one is. */

/** The capability's snapshot as a Solid signal for the life of the component. */
function useRemoteSnapshot(remote: RemoteHostCapability) {
  const [snapshot, setSnapshot] = createSignal<RemoteHostSnapshot>(remote.snapshot())
  onCleanup(remote.onChange(setSnapshot))
  return snapshot
}

function presenceLabel(runtime: RemoteRuntimeSummary): string {
  const status = machineStatus(runtime)
  if (status.kind === "checking") return "checking"
  if (status.kind === "offline") return "asleep"
  if (status.kind === "unpaired") return "unpaired"
  if (status.open === 0) return "awake, nothing open"
  return status.open === 1 ? "1 project open" : `${status.open} projects open`
}

/** What a placement row says under its name: where it runs when a runtime
 *  serves it, otherwise what the machine's remote host is doing about it. */
function placementDetail(placement: Placement, snapshot: RemoteHostSnapshot, runtimeId: string, control?: ProjectControl) {
  switch (control?.status) {
    case "request": return { text: control.stopTracking ? "Requesting stop tracking..." : "Requesting release...", warn: false }
    case "cancel": return { text: control.stopTracking ? "Canceling stop tracking..." : "Canceling release...", warn: false }
    case "status": return { text: control.stopTracking ? "Checking tracking status..." : "Checking release...", warn: false }
    case "open": return { text: "Opening...", warn: false }
    case "waiting": return { text: control.stopTracking ? "Waiting for work to finish before tracking stops. Open to manage it." : "Waiting for work to finish. Open to manage it.", warn: false }
    case "released": return { text: control.message ?? "Released. Open to use this lane again.", warn: control.message !== undefined }
    case "retry":
    case "failed": return { text: control.stopTracking ? `Stop tracking: ${control.message ?? "Check status."}` : control.message, warn: true }
    case "openFailed": return { text: control.message, warn: true }
  }
  switch (projectStatus(snapshot, runtimeId, placement)) {
    case "open": return { text: "Open", warn: false }
    case "starting": return { text: "Starting Flywheel on the machine...", warn: false }
    case "failed": return { text: snapshot.start?.message ?? "Could not start Flywheel on the machine. Open it to try again.", warn: true }
    case "asleep": return { text: "Asleep. Open to start.", warn: false }
  }
}

/** Creating a project on a machine from a repository (PI-REMOTE-021): the
 *  form that names a repository, and under it the row of the project being
 *  created. The machine clones it with its own git access and derives the
 *  folder, so the person names only the repository. It lives as long as the
 *  machine's row: a machine that is away takes no request, and an open form
 *  keeps its text until it is back. */
function NewProject(props: { readonly remote: RemoteHostCapability; readonly snapshot: RemoteHostSnapshot; readonly runtime: RemoteRuntimeSummary; readonly onSelected?: (() => void) | undefined }) {
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const available = () => canCreateProject(props.runtime)
  const [open, setOpen] = createSignal(false)
  const [repository, setRepository] = createSignal("")
  const creation = () => creationOn(props.snapshot, props.runtime.runtimeId)
  const working = () => {
    const current = creation()
    return current !== undefined && current.status !== "failed"
  }
  const create = async () => {
    const text = repository().trim()
    if (text.length === 0 || working() || !available()) return
    try {
      await props.remote.createProject(props.runtime.runtimeId, text)
    } catch {
      // The row under the form says why; the form keeps the text to correct.
      return
    }
    if (controller.signal.aborted) return
    setRepository("")
    setOpen(false)
    props.onSelected?.()
  }
  return (
    <>
      <Show when={open()} fallback={<Show when={available()}><button class="ghost-text new-project-open" onClick={() => setOpen(true)}>New project from repository</button></Show>}>
        <form class="new-project-form" onSubmit={(event) => { event.preventDefault(); void create() }}>
          <input class="pair-input" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck={false} enterkeyhint="go" placeholder="owner/repo or a git URL" aria-label={`Repository to clone on ${props.runtime.label}`} value={repository()} onInput={(event) => setRepository(event.currentTarget.value)} />
          <button class="secondary" type="submit" disabled={repository().trim().length === 0} aria-disabled={working() || !available() || undefined} aria-busy={working() || undefined}>Clone</button>
          <button class="ghost-text" type="button" onClick={() => setOpen(false)}>Cancel</button>
        </form>
      </Show>
      <Show when={creation()}>
        {(current) => {
          const detail = () => creationDetail(current())
          return (
            <div class="placement creating" role="status">
              <span class="placement-name">{detail().name}</span>
              <span class="placement-detail plain" classList={{ warn: detail().warn }}>{detail().text}</span>
            </div>
          )
        }}
      </Show>
    </>
  )
}

type ProjectChoice = "request" | "stopTracking" | "forget" | "cancel" | "status"

function ProjectActions(props: {
  readonly runtime: RemoteRuntimeSummary
  readonly snapshot: RemoteHostSnapshot
  readonly placement: Placement
  readonly control: ProjectControl | undefined
  readonly projects: RemoteHostCapability["projects"]
  readonly attached: boolean
  readonly busy: boolean
  readonly onMenuOpen: () => void
}) {
  const client = useClient()
  const [expanded, setExpanded] = createSignal(false)
  const label = createMemo(() => `${props.placement.projectLabel} on ${props.runtime.label}`)
  const choices = createMemo((): ProjectChoice[] => {
    const status = props.control?.status
    if (status === "waiting" || status === "cancel") return ["cancel"]
    if (status === "failed" || status === "status") return ["status"]
    const result: ProjectChoice[] = []
    const dormant = props.placement.state === "dormant"
    const canRelease = status === "retry" ? !props.control?.stopTracking : !dormant && status !== "released"
    if (props.projects && canRelease) result.push("request")
    if (props.projects && props.runtime.stopTracking) result.push("stopTracking")
    else if (dormant && props.attached) result.push("forget")
    return result
  })
  const text = (choice: ProjectChoice) => {
    const retry = props.control?.status === "retry"
    switch (choice) {
      case "cancel": return props.control?.stopTracking ? "Cancel stop tracking" : "Cancel release"
      case "status": return "Check status"
      case "request": return retry && !props.control?.stopTracking ? "Retry release…" : "Release…"
      case "stopTracking":
      case "forget": return retry && props.control?.stopTracking ? "Retry stop tracking…" : "Stop tracking…"
    }
  }
  let trigger!: HTMLButtonElement
  let backdrop!: HTMLDivElement
  let menu!: HTMLDivElement
  let focusedItem: HTMLButtonElement | undefined
  let confirmation: AbortController | undefined
  const close = () => setExpanded(false)
  const items = () => [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Tab") { close(); return }
    if (!["Escape", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === "Escape") return close()
    const buttons = items()
    const active = menu.ownerDocument.activeElement
    const elements: readonly Element[] = buttons
    const index = active ? elements.indexOf(active) : -1
    const next = event.key === "Home" ? 0 : event.key === "End" ? -1 : index + (event.key === "ArrowUp" ? -1 : 1)
    buttons.at(next % buttons.length)?.focus()
  }
  createEffect(on(expanded, shown => {
    if (!shown) return
    const place = () => {
      const anchor = trigger.getBoundingClientRect()
      const bounds = backdrop.getBoundingClientRect()
      const { width, height } = menu.getBoundingClientRect()
      const below = anchor.bottom - bounds.top + 2
      const above = anchor.top - bounds.top - height - 2
      menu.style.left = `${Math.max(0, Math.min(anchor.right - bounds.left, bounds.width) - width)}px`
      menu.style.top = `${Math.max(0, Math.min(below + height <= bounds.height ? below : above, bounds.height - height))}px`
    }
    // Swapping taller and shorter neighbours can move the trigger without
    // changing its index or the list size. Only the open menu needs to measure.
    createEffect(on(() => props.snapshot, () => {
      place()
      const target = focusedItem ?? items()[0]
      if (target && target !== menu.ownerDocument.activeElement) target.focus({ preventScroll: true })
    }))
    const observer = new (menu.ownerDocument.defaultView!).ResizeObserver(place)
    observer.observe(backdrop)
    observer.observe(menu)
    const list = trigger.closest(".runtime-list")!
    const surface = list.closest(".sheet, .stage-runtimes")!
    observer.observe(list)
    observer.observe(surface)
    onCleanup(() => {
      observer.disconnect()
      focusedItem = undefined
      const target = trigger.isConnected ? trigger : surface.querySelector<HTMLButtonElement>("button:enabled")
      target?.focus({ preventScroll: true })
    })
  }))
  // A reply can change what the person is confirming, even on the same keyed row.
  const terms = createMemo(() => [props.placement.state, props.busy, props.control?.status, ...choices()].join(","))
  createEffect(on([terms, label], () => {
    close()
    onCleanup(() => confirmation?.abort())
  }))
  const choose = async (choice: ProjectChoice) => {
    if (!expanded() || props.busy || confirmation) return
    close()
    const placementId = props.placement.id
    const selection = { runtimeId: props.runtime.runtimeId, placementId }
    if (choice !== "cancel" && choice !== "status") {
      const dialog = new AbortController()
      confirmation = dialog
      const confirmed = await client.confirm(choice === "request" ? {
        title: `Release ${props.placement.projectLabel} from the ${props.runtime.label} lane?`,
        detail: "This disconnects all devices from the project on this lane after work finishes. History and drafts stay. Choose Open when you want to use it again.",
        confirmLabel: "Release",
      } : {
        title: `Stop tracking ${label()}?`,
        detail: choice === "forget" ? FORGET_PROJECT_DETAIL : "If the project is open, Flywheel waits for work to finish, then disconnects all devices from this project on this lane. Only this listing disappears. Files, history, drafts and the other lane stay unchanged. Open it on the machine in this lane to list it again.",
        confirmLabel: "Stop tracking",
        destructive: true,
      }, dialog.signal)
      confirmation = undefined
      if (!confirmed || dialog.signal.aborted) return
    }
    if (choice !== "forget") return props.projects?.releaseProject(selection, choice)
    await client.actions.run(actionKey("remote.forget-project", placementId), async () => {
      const result = await client.connection.dispatch({ type: "remote.project.forget", placementId })
      if (trigger.isConnected && result.kind === "rejected") client.report("warning", result.message)
    })
  }
  return <Show when={choices().length}>
    <button class="placement-trigger" ref={element => { trigger = element }} aria-label={`Actions for ${label()}`} aria-haspopup="menu" aria-expanded={expanded()}
      aria-disabled={props.busy || undefined} aria-busy={props.busy || undefined} onClick={() => {
        if (props.busy) return
        if (expanded()) return close()
        props.onMenuOpen()
        setExpanded(true)
      }}>⋯</button>
    <Show when={expanded()}>
      <div class="placement-backdrop" ref={element => { backdrop = element }} onClick={event => { if (event.target === event.currentTarget) close() }}>
        <div class="placement-menu" ref={element => { menu = element }} role="menu" aria-label={`Actions for ${label()}`} onKeyDown={keyDown}>
          <For each={choices()}>{choice =>
            <button role="menuitem" tabIndex={-1} onFocus={event => { focusedItem = event.currentTarget }} onClick={() => { void choose(choice) }}>{text(choice)}</button>
          }</For>
        </div>
      </div>
    </Show>
  </Show>
}

function RuntimeList(props: { readonly onAdd?: ((runtime: string, offers: ProjectOffers) => void) | undefined; readonly remote: RemoteHostCapability; readonly snapshot: RemoteHostSnapshot; readonly onSelected?: () => void }) {
  const client = useClient()
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  // A second pairing or a change to its list can change the first lane's offer.
  // Control replies publish snapshots too, but do not change presence.
  const refreshTransfers = props.remote.projects?.refreshTransfers
  if (refreshTransfers) {
    const fingerprint = createMemo(() => JSON.stringify(props.snapshot.runtimes.map(({ runtimeId, presence, placements }) => [runtimeId, presence, placements])))
    createEffect(on(fingerprint, () => {
      for (const runtime of props.snapshot.runtimes) void refreshTransfers(runtime.runtimeId)
    }))
  }
  // The latest choice decides. A closed list or an opened menu drops one that still waits.
  let choice = new AbortController()
  /** The row whose choice waits until this project's input is saved. */
  const [leavingFor, setLeavingFor] = createSignal<string>()
  const rowKey = (runtime: RemoteRuntimeSummary, placement: Placement) => `${runtime.runtimeId}.${placement.id}`
  const dropChoice = () => {
    choice.abort()
    setLeavingFor(undefined)
  }
  onCleanup(dropChoice)
  const open = async (runtime: RemoteRuntimeSummary, placement: Placement, transfer?: RelayClient["openInOtherLane"]) => {
    dropChoice()
    client.account?.stay()
    choice = new AbortController()
    const { signal } = choice
    let selection = { runtimeId: runtime.runtimeId, placementId: placement.id }
    try {
      if (transfer) selection = await transfer(selection)
      else if (placement.state === "dormant" && props.remote.projects) await props.remote.projects.openProject(selection)
    } catch {
      // The placement row keeps the reason and offers another attempt.
      return
    }
    if (signal.aborted) return
    const choose = () => {
      props.remote.select(selection)
      props.onSelected?.()
    }
    if (!client.leaveProject || !leavesProject(props.snapshot, selection)) return choose()
    setLeavingFor(rowKey(runtime, placement))
    await client.leaveProject(choose, signal)
    if (!signal.aborted) setLeavingFor(undefined)
  }
  // Forgetting works from the confirmation until the machine or the runtime answers.
  const forgetKey = (runtime: RemoteRuntimeSummary) => actionKey("remote.forget-machine", runtime.runtimeId)
  const forget = async (runtime: RemoteRuntimeSummary) => {
    const confirmed = await client.confirm({ title: `Forget ${runtime.label}?`, detail: "This device will no longer be able to reach it. Pair again from the machine to restore access.", confirmLabel: "Forget", destructive: true }, controller.signal)
    if (confirmed && !controller.signal.aborted) await client.actions.run(forgetKey(runtime), () => props.remote.forget(runtime.runtimeId))
  }
  // The runtime this device is attached to speaks for its machine: its remote
  // view says whether that machine starts runtimes for phones, and it takes the
  // request to stop offering one of that machine's projects.
  const attachedTo = (runtime: RemoteRuntimeSummary) => props.snapshot.selected?.runtimeId === runtime.runtimeId ? client.state().modules.remote : undefined
  return (
    <div class="runtime-list" role="list">
      <Key each={props.snapshot.runtimes} by="runtimeId">
        {(runtime) => (
          <div class="runtime" role="listitem">
            <div class="runtime-head">
              <span class="runtime-name">{runtime().label}</span>
              <span class="runtime-presence" classList={{ online: machineStatus(runtime()).kind === "awake" }}>{presenceLabel(runtime())}</span>
              <button class="row-action" title={`Forget ${runtime().label}`} aria-label={`Forget ${runtime().label}`} aria-busy={client.actions.working(forgetKey(runtime())) || undefined} onClick={() => { void forget(runtime()) }}>
                <Icon path={ICONS.close} size={13} />
              </button>
            </div>
            <Show when={runtime().placements.length === 0}><p class="runtime-note">{machineStatus(runtime()).kind === "unpaired" ? "This machine unpaired this device. Pair again from the machine." : "Wake the machine, or open Flywheel on it, and it appears here. With Remote process initiation on in Flywheel's Remote view, an awake machine lists its projects here even when Flywheel is closed."}</p></Show>
            <div class="placement-list">
              <Key each={projectPlacements(runtime())} by="id">
                {(placement) => {
                  onMount(() => {
                    if (placement().state === "live") void props.remote.projects?.refreshRelease({ runtimeId: runtime().runtimeId, placementId: placement().id })
                  })
                  const selected = () => props.snapshot.selected?.runtimeId === runtime().runtimeId && props.snapshot.selected.placementId === placement().id
                  const control = () => props.snapshot.controls?.find(({ selection }) => selection.runtimeId === runtime().runtimeId && selection.placementId === placement().id)
                  const status = () => control()?.status
                  const busy = () => client.actions.working(actionKey("remote.forget-project", placement().id)) || status() === "request" || status() === "cancel" || status() === "status" || status() === "open"
                  const detail = () => placementDetail(placement(), props.snapshot, runtime().runtimeId, control())
                  return (
                    <div class="placement-row">
                      <div class="placement-group" classList={{ selected: selected(), dormant: placement().state === "dormant" }}>
                        <button class="placement" aria-disabled={busy() || undefined} aria-busy={leavingFor() === rowKey(runtime(), placement()) || undefined} onClick={() => { if (!busy()) void open(runtime(), placement()) }}>
                          <span class="placement-name">{placement().projectLabel}</span>
                          <span class="placement-detail" role="status" classList={{ warn: detail().warn, plain: placement().state === "dormant" || !!control() }}>{detail().text}</span>
                          <span class="placement-version">{placement().state === "live" ? placement().version : "asleep"}</span>
                        </button>
                        <ProjectActions runtime={runtime()} placement={placement()} control={control()} projects={props.remote.projects}
                          snapshot={props.snapshot}
                          attached={attachedTo(runtime()) !== undefined} busy={busy()} onMenuOpen={dropChoice} />
                      </div>
                      <Show when={props.remote.projects?.openInOtherLane && placement().state === "dormant" && control()?.destination}>
                        {(destination) => (
                          <button class="secondary placement-action" aria-disabled={busy() || undefined} aria-busy={busy() || undefined} onClick={() => { if (!busy()) void open(runtime(), placement(), props.remote.projects?.openInOtherLane) }}>
                            {destination().lane === "dev" ? "Open in Dev" : "Open in Installed"}
                          </button>
                        )}
                      </Show>
                    </div>
                  )
                }}
              </Key>
              <Show when={props.onAdd && projectPlacements(runtime()).length === 0 && props.remote.offersOn?.(runtime().runtimeId)}>{offers => <>
                <p class="runtime-note">{ADD_PROJECT_COPY.meaning}</p>
                <button class="primary new-project-first" onClick={() => props.onAdd?.(runtime().runtimeId, offers())}>{ADD_PROJECT_COPY.action}</button>
              </>}</Show>
              <NewProject remote={props.remote} snapshot={props.snapshot} runtime={runtime()} onSelected={props.onSelected} />
            </div>
            <Show when={attachedTo(runtime())}>
              {(remote) => <Show when={remote().processInitiation}>{(state) => <>
                <p class="runtime-note">{state() === "unavailable" ? "Process initiation is unavailable. Open this machine's Remote view to repair it." : state() === "on" ? "Process initiation: on. This machine starts Flywheel for a project you tap while it is awake." : "Process initiation: off. Turn it on with /remote in Flywheel, or `flywheel serve install`."}</p>
                <Show when={remote().lingerOffFor}>{(user) => <p class="runtime-note warn">{lingerNotice(user())}</p>}</Show>
              </>}</Show>}
            </Show>
          </div>
        )}
      </Key>
    </div>
  )
}

function PairPanel(props: { readonly remote: RemoteHostCapability; readonly snapshot: RemoteHostSnapshot }) {
  const client = useClient()
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [code, setCode] = createSignal("")
  const pairing = () => props.snapshot.pairing
  const failure = () => {
    const current = pairing()
    return current.status === "failed" ? current.message : undefined
  }
  const pair = async (text: string) => {
    if (text.trim().length === 0 || pairing().status === "pairing" || controller.signal.aborted) return
    try {
      await props.remote.pair(text.trim())
      if (controller.signal.aborted) return
      setCode("")
      client.report("info", "Paired.")
    } catch (cause) {
      if (!controller.signal.aborted) client.report("warning", cause instanceof Error ? cause.message : String(cause))
    }
  }
  const scan = async () => {
    if (pairing().status === "pairing") return
    const read = await props.remote.scan?.()
    if (read !== undefined) await pair(read)
  }
  return (
    <div class="pair-panel">
      <p class="pair-lead">On the machine, run <code>flywheel remote pair</code> or type <code>/remote</code> in Flywheel, then scan the code it shows.</p>
      <div class="pair-name">
        <span>This device's name, as the machine will list it</span>
        <SheetField label="This device's name" value={props.snapshot.deviceLabel} fullWidth
          working={client.actions.working(actionKey("remote.phone-label"))}
          onCommit={(label) => client.actions.run(actionKey("remote.phone-label"), () => props.remote.setLabel(label), (cause) => client.report("warning", `Flywheel could not name this device: ${cause instanceof Error ? cause.message : String(cause)}`))} />
      </div>
      <div class="pair-actions">
        <Show when={props.remote.scan}>
          <button class="primary" aria-disabled={pairing().status === "pairing" || undefined} onClick={() => { void scan() }}>Scan a code</button>
        </Show>
        <form class="pair-form" onSubmit={(event) => { event.preventDefault(); void pair(code()) }}>
          <input class="pair-input" type="text" inputmode="url" autocomplete="off" placeholder="or paste the link from the code" aria-label="Pairing link" value={code()} onInput={(event) => setCode(event.currentTarget.value)} />
          <button class="secondary" type="submit" aria-disabled={code().trim().length === 0 || pairing().status === "pairing" || undefined}>Pair</button>
        </form>
      </div>
      <Show when={pairing().status === "pairing"}><p class="pair-status">Pairing with the machine...</p></Show>
      <Show when={failure()}>{(message) => <p class="pair-status warn">{message()}</p>}</Show>
    </div>
  )
}

/** The surface while there is no runtime to show. */
export function RuntimesStage(props: { readonly remote: RemoteHostCapability }) {
  const snapshot = useRemoteSnapshot(props.remote)
  const [picker, setPicker] = createSignal<{ runtime: string; offers: ProjectOffers }>()
  const open = () => !snapshot().selected && props.remote.openAddedProject
  const first = () => open() && snapshot().runtimes.every(runtime => !projectPlacements(runtime).length) &&
    snapshot().runtimes.some(runtime => props.remote.offersOn?.(runtime.runtimeId))
  return <>
    <div class="stage stage-runtimes">
      <Mark />
      <div class="stage-title">{snapshot().runtimes.length === 0 ? "Pair this device with a machine" : first() ? ADD_PROJECT_COPY.firstAction : "Choose a project"}</div>
      <Show when={snapshot().runtimes.length > 0 ? snapshot().install : undefined}>
        {(guide) => <InstallGuide guide={guide()} onPrompt={props.remote.promptInstall} />}
      </Show>
      <Show when={snapshot().runtimes.length > 0}>
        <RuntimeList remote={props.remote} snapshot={snapshot()} onAdd={open() ? (runtime, offers) => setPicker({ runtime, offers }) : undefined} />
      </Show>
      <PairPanel remote={props.remote} snapshot={snapshot()} />
      <p class="stage-note">The machine lists this device under Remote as <strong>{snapshot().deviceLabel}</strong> and can unpair it at any time.</p>
    </div>
    <Show when={picker()} keyed>{choice =>
      <AddProjectSheet offers={choice.offers} onClose={() => setPicker(undefined)}
        onAdded={(project, signal) => props.remote.openAddedProject!(choice.runtime, project, signal)} />
    }</Show>
  </>
}

/** The same list as a sheet, once a runtime is open. */
export function RuntimesSheet(props: { readonly remote: RemoteHostCapability }) {
  const client = useClient()
  const snapshot = useRemoteSnapshot(props.remote)
  return (
    <Sheet title="Machines" onClose={client.closeSheet}>
      <Show when={snapshot().runtimes.length > 0 ? snapshot().install : undefined}>
        {(guide) => <InstallGuide guide={guide()} onPrompt={props.remote.promptInstall} />}
      </Show>
      <Show when={snapshot().runtimes.length > 0} fallback={<SheetEmpty>No machine is paired with this device.</SheetEmpty>}>
        <RuntimeList remote={props.remote} snapshot={snapshot()} onSelected={client.closeSheet} />
      </Show>
      <PairPanel remote={props.remote} snapshot={snapshot()} />
    </Sheet>
  )
}
