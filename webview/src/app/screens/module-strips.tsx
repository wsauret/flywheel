import { createComponent, ErrorBoundary, Show, type JSX } from "solid-js"

import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import { describeFailure } from "../../client/format/failure-message.js"
import { webModuleEnabled, type WebModule } from "../../web-module.js"
import { useClient } from "../client-context.js"

/** What every module that is on puts into one slot of the open session, in registry order.
 *  A contribution that throws is contained to itself and reported once, so a broken
 *  module never takes the transcript or the composer with it. */
export function ModuleStrips(props: {
  readonly slot: "strip" | "besideLocation"
  readonly modules: readonly WebModule[]
  /** The published module selection; undefined until the runtime publishes one. */
  readonly enabled: readonly ModuleId[] | undefined
  readonly sessionId: string
  readonly report: (module: WebModule, error: unknown) => void
}): JSX.Element {
  return props.modules.flatMap((module) => {
    const strip = module[props.slot]
    if (!strip) return []
    return [(
      <Show when={webModuleEnabled(module.id, props.enabled)}>
        <ErrorBoundary fallback={(error: unknown) => { props.report(module, error); return null }}>
          {createComponent(strip, { sessionId: props.sessionId })}
        </ErrorBoundary>
      </Show>
    )]
  })
}

/** What the modules say beside the project and branch in the header, for the session that the surrounding client shows. */
export function ModulesBesideLocation(): JSX.Element {
  const client = useClient()
  return <Show when={client.state().sessionId} keyed>{(sessionId) =>
    <ModuleStrips slot="besideLocation" modules={client.modules} enabled={client.state().settings?.moduleIds} sessionId={sessionId}
      report={(module, error) => client.report("warning", `The ${module.id} module could not draw its part of the header: ${describeFailure(error)}`)} />
  }</Show>
}
