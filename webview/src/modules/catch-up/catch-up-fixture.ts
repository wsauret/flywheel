import type { CatchUpView } from "../../../../src/protocol/modules/catch-up/index.js"
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import type { FrontendMutation, FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import type { BackgroundWorkTarget } from "../../../../src/protocol/session/background-index-protocol-types.js"
import { mountToolGroup } from "../../app/transcript/render-ownership-fixture.js"
import { fakePanelSettings, fakeSessionSummary, fakeViewState } from "../../app/client-context-fixture.js"
import type { SessionLink } from "../../client/session/navigation/session-navigation.js"
import type { SessionSummary } from "../../client/session/view-state.js"
import { nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { catchUpWeb } from "./index.js"

/** The session that the transcript shows. */
const SESSION = "render-ownership"

/** Mounts the production transcript with the catch-up module over `blocks`, in a listed session of `kind`. */
export function mountCatchUp(blocks: readonly FrontendOutputBlock[], initial: CatchUpView | null, kind: SessionSummary["kind"] = "chat") {
  const mutations: FrontendMutation[] = []
  const linked: { readonly sessionId: string; readonly link: SessionLink }[] = []
  const targets: BackgroundWorkTarget[] = []
  const marked: (string | undefined)[] = []
  let answer: { readonly ok: true } | { readonly ok: false; readonly error: string } = { ok: true }
  const mounted = mountToolGroup(blocks, undefined, false, false, undefined, undefined, {
    create: (host) => [catchUpWeb.createClient(host), { openTarget: (target) => { targets.push(target); return true } }],
    client: {
      connection: fakeRuntimeConnection({ onDispatch: (mutation) => { mutations.push(mutation) }, mutations: { "catch-up.dismiss": () => answer } }),
      openLinked: (sessionId, link) => { linked.push({ sessionId, link }) },
      markBlock: (id) => { marked.push(id) },
    },
  })
  const idle = fakeViewState()
  const publishView = (view: CatchUpView | null) => { mounted.publish({ modules: { ...idle.modules, "catch-up": view } }) }
  mounted.publish({ settings: fakePanelSettings({ moduleIds: ["catch-up"] }), sessions: [fakeSessionSummary({ id: SESSION, kind, title: "Session" })], modules: { ...idle.modules, "catch-up": initial } })
  const withClass = (name: string) => mounted.elements().filter((node) => String(node.properties.class).split(" ").includes(name))
  const box = () => withClass("catch-up")[0]
  return {
    ...mounted, publishView, mutations, linked, targets, marked, box,
    stage: () => box()?.properties["data-stage"],
    boxText: () => { const shown = box(); return shown && textContent(shown) },
    /** The transcript's rows in order, with the box by its class. */
    order: () => {
      const shown = box()
      return withClass("row").map((node) => shown && nodes(node).includes(shown) ? "catch-up" : String(node.properties["data-block"]))
    },
    lines: () => withClass("catch-up-line"),
    close: () => withClass("catch-up-close")[0],
    more: () => withClass("catch-up-more")[0],
    answerWith: (next: typeof answer) => { answer = next },
    setModules: (moduleIds: readonly ModuleId[]) => { mounted.publish({ settings: fakePanelSettings({ moduleIds }) }) },
  }
}
