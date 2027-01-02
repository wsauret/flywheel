import type { Accessor, Component } from "solid-js"

import type { ModuleId } from "../../src/protocol/runtime/module-ids.js"
import type { RuntimeConnection } from "../../src/protocol/client/runtime/connection.js"
import type { FaultReach } from "../../src/protocol/client/runtime/copy/runtime-fault-copy.js"
import type { RuntimeHealth } from "../../src/protocol/runtime/app-service-types.js"
import type { ModuleRow, DomainReader } from "../../src/protocol/protocol-module.js"
import type { SettingLink } from "../../src/protocol/settings/setting-catalog.js"
import { pageDomainReader } from "./client/domains/module-domain-views.js"
import type { ClientHost } from "./host.js"
import type { ClientContextValue } from "./app/client-context.js"
import type { WorkspacePlace } from "./app/screens/workspace-navigation.js"
import type { PlacementLabels } from "./app/screens/screen-stack.js"
import type { WebModuleClient, WebModuleClientHost } from "./web-module-client.js"

/** The web client's module contract. A module contributes its presence
 *  through the slot map (ARCH-PROTOCOL-034): declarative rows come from its protocol
 *  home, and the component slots below are written once for this client.
 *  `app.tsx` renders every registered module from this shape and names none. */

/** A surface the runtime's `open` outcome opens by id: a sheet of the
 *  module's own, which the app mounts beside its kernel sheets, or a focus
 *  inside the module's strip, which the module opens itself. */
type WebSurface =
  | { readonly id: string; readonly workspace: Component<{ readonly place: WorkspacePlace }> }
  | { readonly id: string; readonly sheet: Component<{ readonly argument?: string }>; readonly refusal?: (argument?: string) => string | undefined }
  | { readonly id: string; readonly open: () => void }

/** Host-owned placement and acquisition UI, available before a runtime answers. */
export interface WebHostPresence {
  readonly stage: Accessor<Component | undefined>
  readonly placement: Accessor<PlacementLabels | undefined>
  /** How the page reaches its runtime, which the fault notice names: the
   *  machine it reaches through the relay, and whether the relay reports
   *  that machine offline. Absent for a host that reaches no machine. */
  readonly reach?: Accessor<FaultReach | undefined>
  /** Whether the host's presence lists the runtime the page reaches as
   *  serving it, such as the chosen project open on its machine. The page
   *  tells its connection each time this turns true (`appeared`). */
  readonly served?: Accessor<boolean>
  readonly navigation?: "stack"
}

/** A module action in the command panel or complete settings sheet. */
export interface WebMenuRow {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly value?: string
  readonly toggle?: boolean
  readonly keepOpen?: boolean
  /** True while the row's action waits on the runtime, read from the actions layer. */
  readonly working?: boolean
  readonly run: () => void
}

export interface WebMenuRows {
  readonly panel: WebMenuRow
  readonly settings: WebMenuRow & SettingLink
}

/** A count a module shows beside the session list's search, with the one
 *  action that addresses it: a surface of the module's own, or a runtime
 *  command by its catalog id. */
export interface ModuleCount {
  readonly id: string
  /** The noun the count counts, in the pill's own words: "3 Alerts". */
  readonly label: string
  readonly count: number
  readonly action: { readonly kind: "surface" | "command"; readonly id: string }
}

/** What a module reads each time Status opens. */
export type WebModuleStatus = {
  /** Names what is read in the person's words, which completes "Could not read". */
  readonly what: string
} & (
  /** Answers rows for one session, or for the defaults, under the profile that it uses. */
  | { readonly rows: (connection: RuntimeConnection, sessionId: string | undefined) => Promise<readonly ModuleRow[]> }
  /** Has the runtime read the module's workspace report again. The module's own status rows draw the report. */
  | { readonly refresh: (connection: RuntimeConnection) => Promise<void> }
)

export interface WebModule {
  readonly id: ModuleId
  /** Replaces the stage's unavailable view after its error boundary catches an error. */
  readonly viewError?: {
    readonly component: Component<{ readonly error: unknown }>
  }
  /** Adds module-owned details to the resident runtime fault notice. */
  readonly runtimeFaultDetail?: Component<{ readonly health: RuntimeHealth }>
  readonly createClient?: (host: WebModuleClientHost) => WebModuleClient
  /** Read only when Status is open. */
  readonly status?: WebModuleStatus
  /** Rendered above the composer for the open session, in registry order. */
  readonly strip?: Component<{ readonly sessionId: string }>
  /** Rendered in the header after the project and branch of the open session, in registry order. It never shrinks, so
   *  it stays short, and it renders nothing while it has nothing to say. */
  readonly besideLocation?: Component<{ readonly sessionId: string }>
  /** A stable section for the open chat, or none. Its presence opens Agents without adding to the working count. */
  readonly agentsOverview?: (read: DomainReader, sessionId: string) => Component | undefined
  /** A client-wide notice that stays visible on the session list as well as a chat. */
  readonly notice?: Component<{ readonly visible: boolean }>
  readonly surfaces?: readonly WebSurface[]
  /** Created under the app's owner; subscriptions stop when disabled or disposed. */
  readonly hostPresence?: (host: ClientHost, enabled: Accessor<boolean>) => WebHostPresence | undefined
  readonly menu?: {
    readonly [K in keyof WebMenuRows]?: (client: ClientContextValue) => readonly WebMenuRows[K][]
  }
  /** One count beside the session list's search, computed from the module's
   *  own views through the reader, or none while there is nothing to count. */
  readonly count?: (read: DomainReader) => ModuleCount | undefined
}

/** Only a published selection can exclude a module, including before connection. */
export function webModuleEnabled(id: ModuleId, enabled: readonly ModuleId[] | undefined): boolean {
  return enabled?.includes(id) ?? true
}

/** The header, command menu and Agents tab agree on which sections are present. */
export function agentsOverviewSections(modules: readonly WebModule[], state: ClientContextValue["state"]): readonly Component[] {
  const { sessionId, settings } = state()
  if (sessionId === undefined) return []
  const read = pageDomainReader(state)
  const sections: Component[] = []
  for (const module of modules) {
    if (!module.agentsOverview || !webModuleEnabled(module.id, settings?.moduleIds)) continue
    const section = module.agentsOverview(read, sessionId)
    if (section) sections.push(section)
  }
  return sections
}
