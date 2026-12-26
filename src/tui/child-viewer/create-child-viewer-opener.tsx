/** @jsxImportSource @opentui/solid */
import { createSignal } from "solid-js"
import { ChildSessionViewer, createChildSessionViewerInput, type ChildSessionViewerProps, type ViewerComposerHost } from "./child-session-viewer.js"
import type { ViewerContext, ViewerHandle } from "../components/modal-stack.js"
import type { ChatInputLike } from "../../infra/substrate/events/chat-input.js"
import type { SessionRow } from "../../protocol/runtime/app-service-types.js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"

export interface ChildPlaces {
  /** Opens a child over the view in front, and settles once it is open, the
   *  person was told why it is not, or the person left that view. */
  openChild(child: Pick<SessionRow, "id" | "kind">): Promise<void>
  /** Names the chat and the view in front now, and answers whether both still
   *  are. An open that reads first opens over the view that the person opened
   *  it from, so it opens nothing once the person went elsewhere or a repeat of
   *  it opened (ARCH-PROTOCOL-085). */
  placeInFront(): () => boolean
  /** Hands an unsent draft to the chat in front now, wherever the person is by
   *  then: they can go to another chat before a send of the view settles and
   *  frees its draft. */
  draftReturn(): ChildSessionViewerProps["returnDraft"]
}
interface ChildViewerOpenerDeps {
  /** Adds `input` to the draft of the chat `chatId`. */
  readonly returnDraft?: (chatId: string, input: ChatInputLike) => void
  /** The chat that the views are over. */
  readonly chatInFront: () => string | undefined
  readonly viewerLayer: ViewerContext
  readonly showToast: ChildSessionViewerProps["showToast"]
  readonly openModuleSession: (session: Pick<SessionRow, "id" | "kind">) => Promise<boolean>
  /** Routes slash text typed in a child view, as the chat composer does. */
  readonly dispatchCommand: (text: string) => Promise<boolean>
  readonly composer: ViewerComposerHost
  readonly viewer: (sessionId: string) => Omit<ChildSessionViewerProps, "sessionId" | "input" | "onClose" | "showToast" | "active" | "focused">
}

/** Ordinary child viewers retain the stack below them. Modules own their own inspection chrome. */
export function createChildViewerOpener(deps: ChildViewerOpenerDeps): ChildPlaces {
  function placeInFront(): () => boolean {
    const chat = deps.chatInFront()
    const view = deps.viewerLayer.stack.at(-1)
    return () => deps.chatInFront() === chat && deps.viewerLayer.stack.at(-1) === view
  }
  function draftReturn(): ChildSessionViewerProps["returnDraft"] {
    const chatId = deps.chatInFront()
    const { returnDraft } = deps
    return returnDraft === undefined || chatId === undefined ? undefined : (draft) => returnDraft(chatId, draft)
  }
  function openViewer(sessionId: string): void {
    const returnDraft = draftReturn()
    const [handle, setHandle] = createSignal<ViewerHandle>()
    const close = () => { handle()?.close() }
    const input = createChildSessionViewerInput({ ...deps.composer, onClose: close, dispatchCommand: deps.dispatchCommand,
      report: (message) => deps.showToast({ message, variant: "warning" }) })
    const opened = deps.viewerLayer.push(() => {
      const viewer = deps.viewer(sessionId)
      return <ChildSessionViewer {...viewer}
        returnDraft={returnDraft}
        sessionId={sessionId} input={input}
        active={() => handle()?.isActive() ?? false} focused={() => handle()?.isFocused() ?? false} onClose={close} showToast={deps.showToast} />
    }, { onKey: input.onKey, onPaste: input.onPaste, route: { kind: "child", sessionId } })
    setHandle(opened)
  }
  return {
    placeInFront,
    draftReturn,
    async openChild(child) {
      const inFront = placeInFront()
      try {
        if (!await deps.openModuleSession(child) && inFront()) openViewer(child.id)
      } catch (cause) {
        // A module's open reads the runtime, and a read can fail while it is busy.
        deps.showToast({ message: `Open failed for ${child.id}: ${errorMessage(cause)}`, variant: "error" })
      }
    },
  }
}
