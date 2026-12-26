import type { ClientHandle, RemoteHostCapability } from "../src/host.js"
import type { RelayHost } from "./relay-host.js"
import type { NotificationAddress } from "../../src/protocol/modules/remote/notification-address.js"
import { isScreenEntry, releaseScreenEntry, type ScreenStackNavigation } from "../src/app/screens/screen-stack.js"
import { sessionOf } from "../src/client/session/navigation/history-place.js"

/** The client for the placement the person chose. One mount serves one
 *  project: a choice of another placement disposes the mount and mounts a
 *  fresh client, so the loading screen, named by the new project, shows at
 *  once and no session of the project left behind stays on screen under the
 *  new name. Choosing the same placement again keeps the client and asks it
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
  readonly navigation: Pick<ScreenStackNavigation, "state" | "replaceState">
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
  relay: Pick<RelayHost, "onSelectionChange"> & { readonly capability: Pick<RemoteHostCapability, "select"> },
  mount: (sessionId?: string, notification?: NotificationAddress) => ClientHandle,
  { navigation, shownChat }: PhonePage,
  initialAddress?: NotificationAddress,
): PlacementClient {
  let pending: NotificationAddress | undefined
  const mountAfresh = (address?: NotificationAddress) => {
    releaseScreenEntry(navigation)
    return mount(address?.sessionId ?? shownChat(), address)
  }
  let handle = initialAddress === undefined && isScreenEntry(navigation.state) ? mount(sessionOf(navigation.state)) : mountAfresh(initialAddress)
  const open = (address: NotificationAddress) => handle.command(address.attention
    ? { type: "attendQuestion", sessionId: address.sessionId }
    : { type: "selectSession", sessionId: address.sessionId, atNewest: true })
  relay.onSelectionChange((placementChanged) => {
    const addressed = pending
    pending = undefined
    if (!placementChanged) {
      handle.command({ type: "ensureConnected" })
      if (addressed) open(addressed)
      return
    }
    handle.dispose()
    handle = mountAfresh(addressed)
  })
  return {
    get handle() { return handle },
    openAddress(address) {
      pending = address
      relay.capability.select(address.selection)
      // The first project choice resolves the waiting socket without a
      // selection-change callback: no old project needs to be unmounted.
      if (pending) { pending = undefined; open(address) }
    },
  }
}
