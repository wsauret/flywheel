import { createRoot, createSignal } from "solid-js"
import { mountSemanticComponent, type SemanticPublication } from "../../../test-support/rows/semantic-rows-fixture.js"
import type { FakeConnectionScript } from "../../../test-support/runtime-connection-fixture.js"
import type { RemoteHostCapability, RemoteHostSnapshot } from "../../../host.js"
import { useClient, type ClientContextValue } from "../../../app/client-context.js"
import { RemoteSheet } from "../sheet.js"
import { RuntimesSheet, RuntimesStage } from "../runtimes.js"

/** A device that has paired with no machine yet. */
const UNPAIRED: RemoteHostSnapshot = { deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [] }

/** Mounts remote surfaces with immutable client and host publications. */
export function mountSemanticRows(kind: "remote" | "machines" | "stage", initial: SemanticPublication, options: { add?: Pick<RemoteHostCapability, "offersOn" | "openAddedProject">; snapshot?: RemoteHostSnapshot; transfers?: Pick<NonNullable<RemoteHostCapability["projects"]>, "refreshTransfers" | "openInOtherLane">; setLabel?: (label: string) => Promise<void>; pair?: (code: string) => Promise<void>; connection?: FakeConnectionScript; leaveProject?: ClientContextValue["leaveProject"] } = {}) {
  return createRoot(dispose => {
    const [snapshot, setSnapshot] = createSignal(options.snapshot ?? UNPAIRED)
    const listeners = new Set<(value: RemoteHostSnapshot) => void>()
    const remote: RemoteHostCapability = {
      ...options.add,
      deviceId: "phone",
      snapshot,
      onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      projects: {
        ...options.transfers,
        refreshRelease: async (target) => { mounted.calls().push([target, "refresh"]) },
        openProject: async (target) => { mounted.calls().push([target, "open"]) },
        releaseProject: async (target, action) => { mounted.calls().push([target, action]) },
      },
      select: (target) => { mounted.calls().push(target) },
      forget: async (id) => { mounted.calls().push(id) },
      setLabel: async (label) => { mounted.calls().push(label); await options.setLabel?.(label) },
      pair: options.pair ?? (async () => { throw new Error("The fixture pairs no machine") }),
      createProject: async (id, repository) => { mounted.calls().push(["create", id, repository]); throw new Error("The fixture creates no project") },
    }
    const mounted = mountSemanticComponent(kind === "remote" ? RemoteSheet : kind === "stage" ? RuntimesStage : RuntimesSheet, initial, options.connection, { remote })
    const client = useClient()
    const confirm = client.confirm
    const titles: string[] = []
    Object.assign(client, { leaveProject: options.leaveProject, confirm(...args: Parameters<typeof confirm>) {
      titles.push(args[0].title)
      return confirm(...args)
    } })
    return {
      ...mounted,
      titles,
      dispose() { mounted.dispose(); dispose() },
      publishSnapshot(next: RemoteHostSnapshot) { setSnapshot(next); for (const listener of listeners) listener(next) },
    }
  })
}
