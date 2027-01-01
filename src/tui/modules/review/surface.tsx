/** @jsxImportSource @opentui/solid */
import { createEffect, createRoot, on, onCleanup } from "solid-js"
import { acrossLanes } from "../../../protocol/client/runtime/connection-failures.js"
import { createReviewClient, reviewTransport } from "../../../protocol/modules/review/client.js"
import { reviewDomain } from "../../../protocol/modules/review/index.js"
import { isTurnAtRest } from "../../../protocol/runtime/app-service-types.js"
import type { ModalHandle } from "../../components/modal-stack.js"
import { useTerminalSize } from "../../context/terminal-size.js"
import { useShellState } from "../../hooks/state/shell-state.js"
import { copyNotice } from "../../terminal/clipboard.js"
import type { TuiControllerHost } from "../../tui-module.js"
import { createReviewModel } from "./model.js"
import { ReviewView } from "./view/index.js"

/** The opener lives with the module, but only an open review follows the chat and reads Git. */
export function createReviewSurface(host: TuiControllerHost) {
  const { signals } = useShellState()
  const terminal = useTerminalSize()
  let handle: ModalHandle | undefined
  createEffect(on(host.foregroundId, () => handle?.close(), { defer: true }))
  onCleanup(() => handle?.close())
  return () => {
    const sessionId = host.foregroundId()
    if (!sessionId || !host.enabled()) return
    handle?.close()
    createRoot((dispose) => {
      const model = createReviewModel({
        sessionId, terminal,
        view: () => host.foregroundId() === sessionId ? host.read(reviewDomain) : undefined,
        atRest: () => {
          const status = signals.statusView(sessionId)
          return status && isTurnAtRest(status)
        },
        connect: changed => createReviewClient(reviewTransport(host.client, (attempt, signal) => acrossLanes(host, attempt, signal)), changed),
        copy: async text => copyNotice(await host.clipboard.copy(text), "code").message,
        close: () => opening.close(),
      })
      const opening = host.modal.replace(() => <ReviewView model={model} />, {
        onKey: model.key, onPaste: model.paste, onClose: dispose,
      })
      handle = opening
    })
  }
}
