import { createComponent } from "solid-js"
import { renderToString } from "solid-js/web"

import type { RuntimeHealth } from "../../../../src/protocol/runtime/app-service-types.js"
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import { ClientContext } from "../client-context.js"
import { BackgroundNotice, ComposerStatus, RuntimeFaultNotice } from "./composer-status.js"
import { fakeClient, fakePanelSettings, fakeViewState } from "../client-context-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import type { ModuleDomainViews } from "../../client/domains/module-domain-views.js"
import { backgroundReads, createReadRetry } from "../../../../src/protocol/client/runtime/background-reads.js"
import type { FaultReach } from "../../../../src/protocol/client/runtime/copy/runtime-fault-copy.js"

export function renderComposerStatus(enabled: readonly ModuleId[] | undefined, health: RuntimeHealth = { kind: "faulted", since: 1 }, views?: Partial<ModuleDomainViews>, failedReads = 0, reach?: FaultReach) {
  const connection = fakeRuntimeConnection()
  const retries = Array.from({ length: failedReads }, (_, index) => {
    const retry = createReadRetry(connection, `view ${index}`, () => {})
    retry.failed(new Error("unavailable"))
    return retry
  })
  const idle = fakeViewState()
  const view = fakeViewState({ modules: { ...idle.modules, ...views }, health, settings: enabled === undefined ? undefined : fakePanelSettings({ moduleIds: enabled }) })
  const client = fakeClient({ connection, state: () => view })
  const html = renderToString(() => createComponent(ClientContext.Provider, {
    value: client,
    get children() { return [createComponent(RuntimeFaultNotice, { reach }), createComponent(BackgroundNotice, {}), createComponent(ComposerStatus, {})] },
  }))
  for (const retry of retries) retry.dispose()
  if (backgroundReads(connection).failing) throw new Error("disposed reads retain their notice")
  return html
}
