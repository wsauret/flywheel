import { createComputed, createEffect, createMemo, createSignal, on, onCleanup, Show, untrack } from "solid-js"

import { actionKey } from "../../client/action-key.js"
import { createClientActions, type ClientActionDeps } from "../../client/actions.js"
import { createPaintedFrame } from "../../client/reading/painted-frame.js"
import type { SessionView } from "../../client/session/session-state.js"
import { ClientContext, useClient, ClientExtensionsProvider, useClientExtensions, type ClientContextValue } from "../client-context.js"
import type { ComposerHandle } from "../composer/composer.js"
import { ConversationBody } from "../composer/conversation-body.js"
import type { PromptOwner } from "../composer/prompt-owner.js"
import { Icon, ICONS } from "../controls/icons.js"
import { SessionNotices } from "../sessions/session-notices.js"
import { WorkspaceSurface } from "../sheets/workspace/workspace-surface.js"
import { createHeaderRows } from "../toolbar/readings/header-rows.js"
import { FindBar } from "../transcript/reading/find-bar.js"
import { FindProvider } from "../transcript/reading/find-target.js"
import type { WorkspacePlace } from "../screens/workspace-navigation.js"

/** The surfaces and sheets that a view opens. Each acts on the session of that view. */
export interface ViewSurfaces extends Pick<ClientContextValue, "openSheet" | "openLocalSheet" | "openSurface" | "surface"> {
  readonly captureSurfaceOpener: ClientActionDeps["captureSurfaceOpener"]
}

/** The client as the components of the view beside the center reach it: the
 *  page's own, with everything that names one session bound to this view. */
function createBesideClient(session: SessionView, center: ClientContextValue, surfacesOf: (client: () => ClientContextValue, session: SessionView) => ViewSurfaces) {
  const state = createPaintedFrame(session, () => {})
  const { captureSurfaceOpener, ...surfaces } = surfacesOf(() => client, session)
  const [finding, setFinding] = createSignal<{ readonly query: string }>()
  const [markedBlock, markBlock] = createSignal<string | undefined>(undefined, { equals: false })
  const own = createClientActions({ session, connection: center.connection, capabilities: center.host.capabilities, report: center.report, captureSurfaceOpener })
  const { openAround, selectSession } = own
  const actions = Object.assign(own, {
    // A new session, another session and a hit in it move the center. The panel's own session is a Retry of its open.
    newSession: center.actions.newSession,
    selectSession: (...[target, link]: Parameters<typeof selectSession>) => { (target === session.sessionId ? selectSession : center.actions.selectSession)(target, link) },
    openAround: async (...[target, id, mode]: Parameters<typeof openAround>) => {
      if (target === session.sessionId) return openAround(target, id, mode)
      center.markBlock(await center.actions.openAround(target, id, mode))
      return undefined
    },
  })
  const client: ClientContextValue = {
    ...center, ...surfaces, session, state, actions, markedBlock, markBlock,
    submissionHeld: () => state().stage !== "ready",
    header: createHeaderRows({ state, actions }),
    openFind: (query) => { setFinding((current) => (query === undefined ? current ?? { query: "" } : { query })) },
    attention: undefined,
    openChild: () => undefined,
    get stack() { return center.stack },
  }
  return { client, finding, closeFind: () => setFinding(undefined) }
}

/** A subagent beside its parent session: the product's own transcript, prompt
 *  and Find under a client that is bound to the subagent's view. The caller
 *  keys it by the view, so every node stays while the panel shows a child. */
export function ChildPanelSurface(props: {
  readonly session: SessionView
  readonly place: WorkspacePlace
  readonly prompts: PromptOwner
  /** Whether the view takes the input that names no view as it comes. */
  readonly takesInput: () => boolean
  readonly surfacesOf: (client: () => ClientContextValue, session: SessionView) => ViewSurfaces
  /** Hears that the panel's client ends, with any sheet that it opened. */
  readonly onEnd: (client: ClientContextValue) => void
  readonly onBack: () => void
}) {
  const center = useClient()
  const { session } = props
  const { client, finding, closeFind } = createBesideClient(session, center, props.surfacesOf)
  const { state } = client
  onCleanup(() => props.onEnd(client))
  // What a module says of its own open place describes the center.
  const extensions = useClientExtensions().map((extension) => ({ ...extension, transcriptEnd: undefined, transcriptInsert: undefined, initialMessageLabel: undefined }))
  let back: HTMLButtonElement | undefined
  let facts: HTMLElement | undefined
  let focusPrompt = (): void => {}
  const frame = () => back?.closest(".sheet")
  const register = (composer: ComposerHandle): void => {
    focusPrompt = composer.focus
    composer.onFocusedDraftMoved = (chat) => {
      const target = props.prompts.of(chat)
      if (target?.takesInput() && !target.covered()) target.focus()
    }
    untrack(() => props.prompts.register({ composer, openFind: client.openFind, root: frame }, props.takesInput()))
    // A prompt that ends under the person's typing hands the keyboard to the line that says how the run stands. That is
    // no button, because the next space of the typing would press it. This runs before the render, which takes the
    // focus out of a prompt that leaves.
    createComputed(on(createMemo(composer.takesInput), (takes) => {
      const focused = facts?.ownerDocument.activeElement
      if (!takes && focused?.closest(".composer") && frame()?.contains(focused)) facts?.focus()
    }, { defer: true }))
  }
  // The line that the person pressed in the panel leaves with its transcript, and the keyboard with it.
  createEffect(on(createMemo(() => state().sessionId), () => {
    const page = back?.ownerDocument
    if (props.place.takesFocus?.() === true && (page?.activeElement == null || page.activeElement === page.body)) back?.focus()
  }, { defer: true }))
  const title = () => state().destinationName ?? "Subagent"
  return (
    <WorkspaceSurface title={title()} place={props.place} onClose={props.place.onClose} pane subject={center.openChild()} heading={<>
      <button ref={(element) => { back = element }} class="ghost" title="Back" aria-label="Back" onClick={() => props.onBack()}><Icon path={ICONS.chevronLeft} size={18} /></button>
      <span class="child-panel-title" title={title()}>{title()}</span>
    </>}>
      <ClientContext.Provider value={client}>
        <ClientExtensionsProvider value={extensions}>
          <FindProvider>
            <div class="pane child-pane"><div class="pane-resident">
              <ConversationBody
                register={register}
                factsLine={(line) => { facts = line }}
                header={<>
                  <SessionNotices
                    notices={state().notices}
                    invokeCommand={client.actions.invokeCommand}
                    dismiss={client.actions.dismissNotice}
                    dismissing={(scope) => client.actions.working(actionKey("dismiss-notice", state().sessionId, scope))}
                  />
                  <Show when={finding()} keyed>{(find) => <FindBar query={find.query} onClose={() => { closeFind(); focusPrompt() }} onTranscriptChange={session.workspace.onTranscriptChange} />}</Show>
                </>}
              />
            </div></div>
          </FindProvider>
        </ClientExtensionsProvider>
      </ClientContext.Provider>
    </WorkspaceSurface>
  )
}
