import { Schema } from "effect"
import { AccountTargetSchema } from "../../src/protocol/client/projects/account-target.js"
import { leavesProject } from "../../src/protocol/modules/remote/machine-picker.js"
import type { AccountTarget, ClientHandle, RemoteHostCapability } from "../src/host.js"
import type { RelayHost, SelectTarget } from "./relay-host.js"
import type { NotificationAddress } from "../../src/protocol/modules/remote/notification-address.js"
import { isScreenEntry, releaseScreenEntry, scopeScreenHistory, type ScreenStackNavigation } from "../src/app/screens/screen-stack.js"
import { sessionOf } from "../src/client/session/navigation/history-place.js"

/** The client for the placement the person chose. One mount serves one
 *  project: a choice of another placement disposes the mount and mounts a
 *  fresh client, so the loading screen, named by the new project, shows at
 *  once and no session of the project left behind stays on screen under the
 *  new name. Reselecting it in Machines keeps the client and asks it
 *  only to make sure it is connected: a working lane stays open and nothing
 *  is read again (PI-REMOTE-007), and a lane that is down or waiting out a
 *  backoff attaches at once, so a start that failed is tried again. */
export interface PlacementClient {
  /** The client on screen now. */
  readonly handle: ClientHandle
  openAddress(address: NotificationAddress): void
}

/** What the phone's page knows of the screen it left. */
interface PhonePage {
  readonly navigation: Pick<ScreenStackNavigation, "state" | "replaceState" | "addPopStateListener" | "go">
  readonly inputScope?: () => string
  /** The chat last on screen in the selected project. */
  readonly shownChat: () => string | undefined
}

/** Mounts a client on the session to open, if any, and on the notification
 *  that named that session, if one did. A notification's session comes first.
 *  A page that the phone ended keeps its history entry, which names the chat
 *  or the list that was on screen, so the first client opens that. An app that
 *  the person relaunched starts with no entry, and the entry of one project
 *  means nothing in another, so there the chat last on screen in the selected
 *  project opens. */
export function mountPerPlacement(
  relay: Pick<RelayHost, "onSelectionChange"> & { readonly capability: Pick<RemoteHostCapability, "select" | "snapshot"> },
  mount: (sessionId: string | undefined, notification: NotificationAddress | undefined, select: SelectTarget, target?: AccountTarget) => ClientHandle,
  { navigation, shownChat, inputScope }: PhonePage,
  initialAddress?: NotificationAddress,
): PlacementClient {
  if (inputScope) scopeScreenHistory(navigation, inputScope)
  let pending: NotificationAddress | undefined
  let pendingTarget: AccountTarget | undefined
  const select: SelectTarget = (selection, target) => {
    pendingTarget = target
    relay.capability.select(selection)
  }
  const mountAfresh = (address?: NotificationAddress, target?: AccountTarget) => {
    releaseScreenEntry(navigation, inputScope?.())
    if (!target) return mount(address?.sessionId ?? shownChat(), address, select)
    const sessionId = target.kind === "session" && !target.action ? target.sessionId : undefined
    return mount(sessionId, undefined, select, target)
  }
  function start() {
    const entry = navigation.state
    if (initialAddress || !isScreenEntry(entry)) return mountAfresh(initialAddress)
    if (inputScope && !isScreenEntry(entry, inputScope())) {
      releaseScreenEntry(navigation, inputScope())
      return mount(undefined, undefined, select)
    }
    // Only a replacement of this exact project can carry an unfinished
    // action. A fragment can name a session but never supply an action.
    if (entry instanceof Object && "flywheelAccountTarget" in entry) {
      if (inputScope && Schema.is(AccountTargetSchema)(entry.flywheelAccountTarget)) {
        return mountAfresh(undefined, entry.flywheelAccountTarget)
      }
      releaseScreenEntry(navigation, inputScope?.())
    }
    return mount(sessionOf(navigation.state), undefined, select)
  }
  let handle = start()
  const open = (address: NotificationAddress) => handle.command(address.attention
    ? { type: "attendQuestion", sessionId: address.sessionId }
    : { type: "selectSession", sessionId: address.sessionId, atNewest: true })
  relay.onSelectionChange((placementChanged) => {
    const target = pendingTarget
    pendingTarget = undefined
    const addressed = pending
    pending = undefined
    // Before admission even the selected project uses a saved draft
    // handoff. Its target must reach the new mount to wait for admission.
    if (!placementChanged && !target) {
      // The relay can resolve an earlier placement id without a new mount.
      const entry = navigation.state
      const scope = inputScope?.()
      if (scope !== undefined && entry instanceof Object && "flywheelAccountScope" in entry && entry.flywheelAccountScope !== scope) {
        navigation.replaceState({ ...entry, flywheelAccountScope: scope })
      }
      handle.command({ type: "ensureConnected" })
      if (addressed) open(addressed)
      return
    }
    handle.dispose()
    handle = mountAfresh(addressed, target)
  })
  return {
    get handle() { return handle },
    openAddress(address) {
      const choose = () => {
        pending = address
        relay.capability.select(address.selection)
      }
      if (leavesProject(relay.capability.snapshot(), address.selection)) void handle.leaveProject(choose)
      else choose()
    },
  }
}
