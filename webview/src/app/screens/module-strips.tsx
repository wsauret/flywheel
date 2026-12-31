import { createComponent, ErrorBoundary, Show, type JSX } from "solid-js"

import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import { webModuleEnabled, type WebModule } from "../../web-module.js"

/** The strip of every module that is on, for the open session, in registry order.
 *  A strip that throws is contained to itself and reported once, so a broken
 *  module never takes the transcript or the composer with it. */
export function ModuleStrips(props: {
  readonly modules: readonly WebModule[]
  /** The published module selection; undefined until the runtime publishes one. */
  readonly enabled: readonly ModuleId[] | undefined
  readonly sessionId: string
  readonly report: (module: WebModule, error: unknown) => void
}): JSX.Element {
  return props.modules.flatMap((module) => {
    const strip = module.strip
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
