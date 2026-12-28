import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import type { RecordedProject } from "../../../infra/projects/project-records.js"
import type { NotificationEpisodeInput } from "../../../infra/substrate/events/notification-episode.js"
import { CLOUD_AGENTS_COMMAND_NAME, CLOUD_AGENTS_SURFACE, cloudAgentsCursor, EMPTY_CLOUD_AGENTS_VIEW, type CloudAgentsView } from "../../../protocol/modules/cloud-agents.js"
import type { AccountProjectModuleServices } from "../../app-service/account/projects/account-module-services.js"
import type { ModuleServiceInstance } from "../../app-service/executor/execution/module-service-host.js"
import type { CloudAgentsAccount } from "./control/account-server.js"
import type { CloudAgentsControl, CloudAgentsState } from "./control/cloud-agents-control.js"

/** The account-lifetime half of the module, which each project's service reaches by this handle. */
const cloudAgentsAccount = moduleServiceHandle<CloudAgentsAccount>("cloud-agents")

/** The project-lifetime half: it brings the control's view of this project to the clients, and states the notices. */
export interface CloudAgentsService extends ModuleServiceInstance {
  /** The project as the control knows it. */
  readonly addressName: string
  /** The control, or undefined while the module is off or its account service does not run. */
  control(): CloudAgentsControl | undefined
  /** Why the account service does not run, or undefined for a module that is only off or starts now. */
  unavailable(): string | undefined
  view(): CloudAgentsView
  /** The model that writes the setup script, or undefined while the executor has not told it. */
  scriptModel(): string | undefined
  /** Checks for guidance edits while an interactive client has the project open. */
  followGuidance(connection: AbortSignal): void
  /** Shows the machines to the client behind `connection`, which hears each change of them until it says otherwise or
   *  ends. */
  watch(open: boolean, connection: AbortSignal): void
}
export const cloudAgentsService = moduleServiceHandle<CloudAgentsService>("cloud-agents")

const REBUILD_NOTICE = "cloud-agents.rebuild"
const IDENTITY_NOTICE = "cloud-agents.identity"
const OPEN = { kind: "open-surface", surface: CLOUD_AGENTS_SURFACE, name: CLOUD_AGENTS_COMMAND_NAME } as const

/** The one notice of a cloud identity that AWS refuses (PI-CLOUD-017). */
const identityNotice = (message: string): NotificationEpisodeInput =>
  ({ type: "raise", occurrence: { sourceId: IDENTITY_NOTICE, title: "Cloud agents need a repair", message, severity: "alert", action: OPEN } })

/** The notices that a view calls for. Raising one that stands, or resolving one that does not, changes nothing.
 *  `usesMachines` tells whether a refused identity stops agents, and not only a setup that made no image yet. */
function noticesOf({ image, identityProblem, setup }: CloudAgentsState, usesMachines: () => boolean): readonly [rebuild: NotificationEpisodeInput, identity: NotificationEpisodeInput] {
  // Only the surface tells how a setup goes that the person started there (PI-CLOUD-024).
  const failure = setup === undefined && image?.state === "failed" && image.builtAt !== undefined ? image.failure : undefined
  return [
    failure === undefined ? { type: "resolve", sourceId: REBUILD_NOTICE }
      : { type: "raise", occurrence: { sourceId: REBUILD_NOTICE, title: "The machine image was not rebuilt", message: `${failure.message} Cloud agents go on with the earlier image.`, severity: "warning", action: OPEN } },
    identityProblem === null || !usesMachines() ? { type: "resolve", sourceId: IDENTITY_NOTICE } : identityNotice(identityProblem.message),
  ]
}

export function createCloudAgentsService(services: Pick<AccountProjectModuleServices, "accountModules" | "chatDefault" | "enabled" | "notify" | "onSelectionChanged" | "publish"> & { readonly project: { readonly address: Pick<RecordedProject["address"], "name"> } }): CloudAgentsService {
  const { name: addressName } = services.project.address
  const watching = new Set<AbortSignal>()
  const clients = new Set<AbortSignal>()
  let guidanceTimer: ReturnType<typeof setInterval> | undefined
  const stated = new Map<string, string>()
  let stopControl: (() => void) | undefined
  let followed: CloudAgentsControl | undefined
  /** What the clients have, so that a change of a machine reads nothing else. */
  let state: CloudAgentsState | undefined
  let lacksPrice = false

  const control = (): CloudAgentsControl | undefined => services.enabled() ? services.accountModules?.service(cloudAgentsAccount)?.control : undefined

  const readState = (): CloudAgentsState => control()?.view(addressName, watching.size > 0) ?? EMPTY_CLOUD_AGENTS_VIEW
  const withMachines = (of: CloudAgentsState): CloudAgentsView => ({ ...of, machines: watching.size > 0 ? control()?.machines(addressName) ?? null : null })

  function publish(): void {
    state ??= readState()
    const cloudAgents = withMachines(state)
    services.publish({ cursor: cloudAgentsCursor(), payload: { kind: "cloud_agents.changed", cloudAgents } })
    // The first machine of today in another region needs a price that nobody asked for yet. One read is enough, because
    // a price list that does not answer must not be asked at each change of a machine.
    const lacked = lacksPrice
    lacksPrice = cloudAgents.machines?.today === null
    if (lacksPrice && !lacked) void control()?.readPrice(addressName)
  }

  function stateChanged(): void {
    state = readState()
    publish()
    // A project that never had cloud agents states nothing.
    if (state.project === null && stated.size === 0) return
    const { image } = state
    const usesMachines = (): boolean => image?.builtAt !== undefined || (control()?.machines(addressName).rows.length ?? 0) > 0
    for (const notice of noticesOf(state, usesMachines)) {
      const id = notice.type === "raise" ? notice.occurrence.sourceId : notice.type === "resolve" ? notice.sourceId : ""
      const says = notice.type === "raise" ? notice.occurrence.message : ""
      if (stated.get(id) === says) continue
      stated.set(id, says)
      void services.notify(notice)
    }
  }

  /** Follows the control that runs now, which a changed configuration of the account can replace. */
  function follow(): void {
    const current = control()
    if (current !== followed) {
      stopControl?.()
      followed = current
      stopControl = current?.subscribe((change) => {
        if (change === "state") stateChanged()
        else if (watching.size > 0) publish()
      })
    }
    stateChanged()
  }

  const stops = [services.accountModules?.subscribe(follow), services.onSelectionChanged(follow)]

  function unwatch(connection: AbortSignal): void {
    if (watching.delete(connection) && watching.size === 0) publish()
  }

  return {
    addressName, control,
    view: () => withMachines(readState()),
    scriptModel() {
      const chat = services.chatDefault()
      return chat.kind === "model" ? chat.model : undefined
    },
    unavailable() {
      const fault = services.accountModules?.fault(cloudAgentsAccount.moduleId)
      return fault === undefined ? undefined : `Cloud agents could not start: ${fault}`
    },
    start: follow,
    followGuidance(connection) {
      if (connection.aborted || clients.has(connection)) return
      clients.add(connection)
      guidanceTimer ??= setInterval(() => control()?.checkGuidance(addressName), 5 * 60_000)
      connection.addEventListener("abort", () => {
        clients.delete(connection)
        if (clients.size > 0) return
        clearInterval(guidanceTimer)
        guidanceTimer = undefined
      }, { once: true })
    },
    watch(open, connection) {
      if (!open || connection.aborted) {
        unwatch(connection)
        return
      }
      if (watching.has(connection)) return
      watching.add(connection)
      if (watching.size === 1) state = readState()
      connection.addEventListener("abort", () => unwatch(connection), { once: true })
      void control()?.readPrice(addressName)
      publish()
    },
    async dispose() {
      clearInterval(guidanceTimer)
      stopControl?.()
      for (const stop of stops) await stop?.()
    },
  }
}
