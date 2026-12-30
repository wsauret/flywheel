import { createSignal } from "solid-js"
import { createRuntimeConnection } from "../../src/protocol/client/runtime/connection.js"
import { createAccountFeedReader, type ConnectAccountFeed } from "../../src/protocol/client/session/account-feed-reader.js"
import { createRelayClient, type RelayClient, type RelayClientOptions } from "../../src/protocol/modules/remote/relay-client.js"
import type { DeviceStore, RemoteSelection } from "../../src/protocol/modules/remote/relay-device.js"
import { projectPlacements, type MachinePickerSnapshot } from "../../src/protocol/modules/remote/machine-picker.js"
import type { AccountHostCapability, AccountTarget, RemoteHostCapability, RemoteHostSnapshot } from "../src/host.js"
import { inputScopeOf } from "./selection-state.js"
import { installGuideFor } from "./install-guide.js"

/** The phone host's half of remote access: the `remote` capability the client
 *  renders from, and the `Socket` layer that reaches the selected placement.
 *
 *  Pairing, presence, waking, and the sealed attach are the shared relay
 *  client's (`relay-client.ts`), which every client that reaches a runtime
 *  through the relay uses. The phone adds what only a browser on a phone has:
 *  the camera, offered as `scan`, and the guide to installing the page as an
 *  app, with the browser's install prompt where it has one. */

export type SelectTarget = (selection: RemoteSelection, target: AccountTarget) => void

export interface RelayHost extends Pick<RelayClient, "socket" | "onSelectionChange"> {
  readonly capability: RemoteHostCapability
  /** Bind input and machine access to one mount. Only an explicit choice wakes a project. */
  placement(select: SelectTarget): {
    readonly inputScope: () => string
    readonly account?: AccountHostCapability
  }
}

export async function createRelayHost(store: DeviceStore, options: RelayClientOptions & { readonly scan?: () => Promise<string | undefined> } = {}): Promise<RelayHost> {
  const listeners = new Set<(snapshot: RemoteHostSnapshot) => void>()

  // Chromium hands over the install prompt as an event to hold and call later;
  // Safari has no such API and the guide names its taps instead. `appinstalled`
  // ends the guide in the tab that installed, before the display mode changes.
  // Both listen before the relay client loads the store: the prompt fires once
  // per page load, and a page that missed it can only show the menu steps.
  interface InstallPromptEvent extends Event { prompt(): Promise<void>; readonly userChoice: Promise<{ readonly outcome: "accepted" | "dismissed" }> }
  let installPrompt: InstallPromptEvent | undefined
  let installed = window.matchMedia("(display-mode: standalone)").matches || ("standalone" in navigator && navigator.standalone === true)
  // The relay client's latest snapshot, once it has loaded the store.
  let picker: MachinePickerSnapshot | undefined

  function install(): Pick<RemoteHostSnapshot, "install"> {
    const guide = installGuideFor({ standalone: installed, userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, canPrompt: installPrompt !== undefined })
    return guide === undefined ? {} : { install: guide }
  }
  function emit(current: RemoteHostSnapshot): void {
    for (const listener of listeners) listener(current)
  }
  function publish(): void {
    if (picker) emit({ ...picker, ...install() })
  }

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault()
    installPrompt = event as InstallPromptEvent // oxlint-disable-line typescript/consistent-type-assertions -- boundary: lib.dom does not type the install prompt event
    publish()
  })
  window.addEventListener("appinstalled", () => {
    installed = true
    installPrompt = undefined
    publish()
  })

  const client = await createRelayClient(store, options)
  function machineFeed(runtimeId: string, pairing: AbortSignal) {
    const release = new AbortController()
    const access = AbortSignal.any([pairing, release.signal])
    const revoke = () => release.abort()
    const connect: ConnectAccountFeed = (receive, signal) => client.connectAccountFeed(runtimeId, receive, signal)
    const reader = createAccountFeedReader({ connect })
    access.addEventListener("abort", reader.close, { once: true })
    const [offers, setOffers] = createSignal(client.offersOn(runtimeId))
    return { runtimeId, access, revoke, connect, reader, offers, setOffers }
  }
  let feed: ReturnType<typeof machineFeed> | undefined
  picker = client.snapshot()
  client.onChange((next) => {
    if (feed && feed.runtimeId !== next.selected?.runtimeId) {
      feed.revoke()
      feed = undefined
    }
    if (feed) feed.setOffers(client.offersOn(feed.runtimeId))
    picker = next
    publish()
  })

  const capability: RemoteHostCapability = {
    deviceId: client.deviceId,
    snapshot: () => ({ ...client.snapshot(), ...install() }),
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    pair: client.pair,
    setLabel: client.setLabel,
    select: client.select,
    projects: {
      refreshRelease: client.refreshRelease,
      openProject: client.openProject,
      releaseProject: client.releaseProject,
      refreshTransfers: client.refreshTransfers,
      openInOtherLane: client.openInOtherLane,
    },
    forget: client.forget,
    createProject: client.createProject,
    offersOn: client.offersOn,
    async openAddedProject(runtimeId, placementId, signal) {
      if (signal.aborted) return
      if (!active || active.selection() || !client.offersOn(runtimeId)) throw new Error("The selected project changed.")
      active.select({ runtimeId, placementId }, { kind: "new" })
    },
    ...(options.scan ? { scan: options.scan } : {}),
    async promptInstall() {
      const prompt = installPrompt
      if (!prompt) return false
      await prompt.prompt()
      const choice = await prompt.userChoice
      // The event is single use whatever the answer.
      installPrompt = undefined
      publish()
      return choice.outcome === "accepted"
    },
  }

  let choice = 0
  function placementScope(selected: RemoteSelection | undefined, select: SelectTarget) {
    const [selection, setSelection] = createSignal(selected)
    const pairing = selected && client.pairingLifetime(selected.runtimeId)
    return { selection, setSelection, pairing, select }
  }
  let active: ReturnType<typeof placementScope> | undefined
  return {
    capability,
    socket: client.socket,
    onSelectionChange(listener) {
      // The shared client parks its first socket until selection and only
      // announces subsequent choices. The phone needs a scoped mount even
      // on that first choice, including when cloning chose the project.
      const first = client.onChange(({ selected }) => {
        if (!active || !selected) return
        const previous = active.selection()
        // Re-pairing restores admission even if the choice did not change.
        if (!previous || (previous === selected && client.pairingLifetime(selected.runtimeId) !== active.pairing)) listener(true)
      })
      const later = client.onSelectionChange(changed => {
        // An earlier placement id can resolve in place to the same project.
        choice++
        if (!changed) active?.setSelection(client.snapshot().selected)
        listener(changed)
      })
      return () => { first(); later() }
    },
    placement(select) {
      const { selected, runtimes } = client.snapshot()
      const scope = placementScope(selected, select)
      active = scope
      const { selection, pairing } = scope
      const inputScope = () => inputScopeOf(selection())
      const machine = runtimes.find(runtime => runtime.runtimeId === selected?.runtimeId)
      if (!selected || !machine || !pairing || pairing.aborted) return { inputScope }
      const { runtimeId, placementId: originalId } = selected
      const originalName = machine.label
      if (!feed || feed.access.aborted) feed = machineFeed(runtimeId, pairing)
      const { access, reader, connect, offers } = feed
      let leaving = false
      function current() {
        const snapshot = client.snapshot()
        const runtime = snapshot.runtimes.find(candidate => candidate.runtimeId === runtimeId)
        if (access.aborted || active !== scope || !runtime || snapshot.selected !== selection()) throw new Error("The selected project changed.")
        return runtime
      }
      function available(placementId: string) {
        const project = projectPlacements(current()).find(candidate => candidate.id === placementId)
        if (!project) throw new Error("Choose another available project.")
        return project
      }
      return {
        inputScope,
        account: {
          machineId: runtimeId,
          get projectOffers() { return offers() },
          reader,
          get machineName() { return picker?.runtimes.find(runtime => runtime.runtimeId === runtimeId)?.label ?? originalName },
          get projectId() { return selection()?.placementId ?? originalId },
          async connect(receive, signal) {
            current()
            await connect(receive, signal)
          },
          onRevoked(listener) {
            if (access.aborted) listener()
            access.addEventListener("abort", listener)
            return () => access.removeEventListener("abort", listener)
          },
          async forget(id) {
            current()
            return client.forgetProject(runtimeId, id)
          },
          async setProjectColor(id, slot) {
            current()
            return client.setProjectColor(runtimeId, id, slot)
          },
          async attachDecision(placementId, signal, clientIdentity) {
            const lifetime = AbortSignal.any([access, signal])
            lifetime.throwIfAborted()
            const destination = { runtimeId, placementId }
            if (available(placementId).state === "dormant") await client.openProject(destination)
            lifetime.throwIfAborted()
            current()
            const connection = createRuntimeConnection({
              socket: client.socketFor(destination, lifetime),
              ...(clientIdentity === undefined ? {} : { clientIdentity }),
              onClientMismatch: () => connection.fault("Open this chat to load the current version of Flywheel."),
            })
            lifetime.addEventListener("abort", () => { void connection.close() }, { once: true })
            return connection
          },
          async open(placementId, target, leave = async commit => { commit() }) {
            const project = available(placementId)
            if (leaving) throw new Error("A project switch is already in progress.")
            const destination = { runtimeId, placementId }
            const request = ++choice
            if (project.state === "dormant") await client.openProject(destination)
            if (request !== choice) return
            // Concurrent saves share the first commit callback.
            leaving = true
            try {
              await leave(() => {
                current()
                if (request !== choice) throw new Error("The selected project changed.")
                select(destination, target)
              })
            } finally {
              leaving = false
            }
          },
        },
      }
    },
  }
}
