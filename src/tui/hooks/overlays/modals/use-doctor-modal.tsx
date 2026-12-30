/** @jsxImportSource @opentui/solid */
import { createRoot, onCleanup } from "solid-js"
import type { AttachedRuntimeClient } from "../../../../protocol/runtime/app-service-types.js"
import type { ModalContext } from "../../../components/modal-stack.js"
import { isReading } from "../../../components/modal/reading-retry.js"
import { createModalScrollController } from "../../../components/modal/scroll/modal-scroll-controller.js"
import { DoctorModal } from "../../../modals/doctor-modal.js"
import { createReading } from "../../state/domains/create-reading.js"

/** Each opening owns its query and its scroll position until the person closes it. */
export function openDoctorModal(modal: ModalContext, client: Pick<AttachedRuntimeClient, "query" | "onLane">): void {
  createRoot((dispose) => {
    const check = new AbortController()
    onCleanup(() => check.abort())
    const report = createReading(client, () => ({ key: "doctor", read: () => client.query({ type: "doctorReport" }, { signal: check.signal }) }))
    const scroll = createModalScrollController()
    const refresh = () => {
      if (!isReading(report.held())) void report.refresh()
    }
    const close = () => entry.close()
    const entry = modal.replace(() => <DoctorModal report={report.held()} scroll={scroll} onRefresh={refresh} onClose={close} />, {
      onClose: dispose,
      onKey(event) {
        switch (event.name) {
          case "escape": close(); break
          case "r": refresh(); break
          case "up": scroll.scrollBy(-1); break
          case "down": scroll.scrollBy(1); break
          case "pageup": scroll.pageBy(-1); break
          case "pagedown": scroll.pageBy(1); break
          default: return
        }
        event.preventDefault?.()
      },
    })
  })
}
