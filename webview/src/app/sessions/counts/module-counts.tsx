import { Key } from "@solid-primitives/keyed"

import { pageDomainReader } from "../../../client/domains/module-domain-views.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { webModuleEnabled, type ModuleCount, type WebModule } from "../../../web-module.js"
import { useClient } from "../../client-context.js"

/** The counts beside the session list's search: every enabled module's, from
 *  its own views, in registry order. A selector that throws contributes no
 *  count and is reported once naming the module, so a broken module never takes
 *  the search with it. */
export function ModuleCounts() {
  const client = useClient()
  const reported = new Set<WebModule>()
  const counts = (): readonly ModuleCount[] => {
    const read = pageDomainReader(client.state)
    const enabled = client.state().settings?.moduleIds
    return client.modules.flatMap((module) => {
      if (!module.count || !webModuleEnabled(module.id, enabled)) return []
      try {
        const count = module.count(read)
        return count === undefined ? [] : [count]
      } catch (error) {
        if (!reported.has(module)) {
          reported.add(module)
          client.report("warning", `The ${module.id} module could not read its count: ${describeFailure(error)}`)
        }
        return []
      }
    })
  }
  const run = ({ action }: ModuleCount): void => {
    if (action.kind === "surface") client.openSurface(action.id)
    else client.actions.invokeCommand(action.id)
  }
  return (
    <Key each={counts()} by="id">
      {(count) => (
        <button class="module-count" aria-busy={(count().action.kind === "command" && client.actions.commandWorking(client.state().sessionId, count().action.id)) || undefined} onClick={() => run(count())}>
          <span class="module-count-number">{count().count}</span> {count().label}
        </button>
      )}
    </Key>
  )
}
