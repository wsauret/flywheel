/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createRoot, createSignal, on, onCleanup, Show, untrack } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { describeReclaimOutcome, describeReclaimRun, previewShowsView, RECLAIM_LABELS, describeReclaimPress, RECLAIM_STORAGE_COMMAND_NAME, reclaimSettled, runReclaim, storageDomain, type ReclaimRun } from "../../../protocol/modules/reclaim-storage.js"
import { answerOrRecord } from "../../../protocol/client/runtime/connection-failures.js"
import { currentOf, isReading, newerOf, offersRetry, shownOf } from "../../../protocol/runtime/reading.js"
import { formatStorageBytes } from "../../../protocol/store-reclaim.js"
import { Button } from "../../components/controls/button.js"
import type { ListModalKeyEvent } from "../../components/modal/select/modal-list-keys.js"
import { ModalFrame } from "../../components/modal/modal-frame.js"
import { ReadingView } from "../../components/modal/reading-view.js"
import { createReading } from "../../hooks/state/domains/create-reading.js"
import type { ModalHandle } from "../../components/modal-stack.js"
import { useTheme } from "../../context/theme.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import type { TuiControllerHost } from "../../tui-module.js"

type Host = Pick<TuiControllerHost, "read"> & Pick<TuiControllerHost["client"], "query" | "dispatch"> & Pick<TuiControllerHost, "onLane">

/** One opening: it reads the preview when it opens and again whenever the
 *  live view moves past it, and Enter sends the run only while the preview
 *  is current and allows one, and no run is under way. */
function createReclaimModel(host: Host, close: () => void) {
  const [run, setRun] = createSignal<ReclaimRun>()
  const closed = new AbortController()
  onCleanup(() => { closed.abort() })
  const view = () => host.read(storageDomain)
  const lastRunAt = createMemo(() => view()?.lastReclaim?.at ?? null)
  const live = createMemo(() => { const current = view(); return current === undefined ? "" : `${current.usage?.storeBytes}/${current.usage?.reclaimableBytes}/${current.lastReclaim?.at}` })
  const look = () => untrack(() => ({ live: live(), lastRunAt: lastRunAt() }))
  /** The live view as the last read of the preview started. */
  let seen = look()
  // The preview has a wrapper because "no store" is an answer.
  const reading = createReading(host, () => ({ key: "storage", read: async () => {
    seen = look()
    return { preview: await host.query({ type: "storage.reclaimPreview" }) }
  } }))
  const stored = reading.held
  const refresh = () => { if (!isReading(stored())) void reading.refresh() }
  // One read at a time: a view that moves during it is compared once it ends. A failed read confirmed no sizes, so then
  // every move reads again, also one back to the sizes on screen.
  createEffect(on([live, () => isReading(stored())], ([now, busy]) => {
    if (busy || now === seen.live) return
    if (offersRetry(stored()) || !previewShowsView(shownOf(stored())?.preview, seen.lastRunAt, view())) refresh()
  }, { defer: true }))
  // A newer run ends what this opening says of its own.
  createEffect(() => { if (reclaimSettled(run(), lastRunAt())) setRun(undefined) })
  /** Whether the preview allows a run. The button stays while the sizes are read again, and waits for them. */
  const offersRun = () => { const preview = shownOf(stored())?.preview; return preview != null && preview.refusal === undefined && (run() === undefined || run()?.kind === "failed" || run()?.kind === "unknown") }
  const canConfirm = () => offersRun() && currentOf(stored()) !== undefined && newerOf(stored()) === undefined
  const confirm = () => {
    if (!canConfirm()) return
    const show = (next: ReclaimRun | undefined) => { if (!closed.signal.aborted) setRun(next) }
    runReclaim(host, lastRunAt(), (command) => answerOrRecord(host, command, closed.signal), show).then(show, (cause: unknown) => { show({ kind: "failed", error: errorMessage(cause) }) })
  }
  const lastRun = () => { const last = view()?.lastReclaim; return last ? describeReclaimOutcome(last.outcome) : undefined }
  const key = (event: ListModalKeyEvent) => {
    const name = event.name.toLowerCase()
    if (name === "escape") close()
    else if (name === "return" || name === "enter") confirm()
    else if (name === "r") refresh()
    else return
    event.preventDefault?.()
  }
  return { stored, refresh, run, offersRun, canConfirm, confirm, lastRun, key, close }
}

type ReclaimModel = ReturnType<typeof createReclaimModel>

function ReclaimStorageModal(props: { model: ReclaimModel }) {
  const { theme } = useTheme()
  const { modalWidth } = useModalDimensions(72)
  const runColor = (run: ReclaimRun) => run.kind === "started" ? theme.success : run.kind === "unknown" ? theme.warning : run.kind === "failed" ? theme.error : theme.textMuted
  return <ModalFrame title={RECLAIM_STORAGE_COMMAND_NAME} width={modalWidth()} onClose={props.model.close} gap={1}>
    <ReadingView of={props.model.stored()} what="storage" retry={{ hotkey: "r", run: props.model.refresh }}>{(stored) =>
      <Show when={stored().preview} fallback={<text fg={theme.textMuted}>This project holds no Flywheel store, or no Flywheel service serves it.</text>}>{(preview) => <>
        <box flexDirection="column">
          <text fg={theme.text}>{`${RECLAIM_LABELS.store}: ${formatStorageBytes(preview().storeBytes)}`}</text>
          <text fg={theme.text}>{`${RECLAIM_LABELS.reclaimable}: ${formatStorageBytes(preview().reclaimableBytes)}`}</text>
          <text fg={theme.text}>{`${RECLAIM_LABELS.free}: ${formatStorageBytes(preview().freeBytes)}`}</text>
          <Show when={preview().freeBytes < preview().neededBytes}><text fg={theme.warning}>{`Needed: ${formatStorageBytes(preview().neededBytes)}`}</text></Show>
          <Show when={props.model.lastRun()}>{(last) => <text fg={theme.textMuted}>{`Last run: ${last()}`}</text>}</Show>
        </box>
        <text fg={theme.textMuted}>{describeReclaimRun(preview())}</text>
        <Show when={preview().refusal}>{(refusal) => <text fg={theme.warning}>{refusal()}</text>}</Show>
      </>}</Show>
    }</ReadingView>
    <Show when={props.model.run()}>{(run) => <text fg={runColor(run())}>{describeReclaimPress(run())}</text>}</Show>
    <box flexDirection="row" gap={1}>
      <Show when={props.model.offersRun()}><Button label="Reclaim storage" hotkey="enter" disabled={!props.model.canConfirm()} onPress={props.model.confirm} /></Show>
      <Button label="Close" hotkey="esc" muted onPress={props.model.close} />
    </box>
  </ModalFrame>
}

/** The cached opener gives each modal a fresh owner and releases it on close. */
export function createReclaimStorageSurface({ client, modal, onLane, read }: Pick<TuiControllerHost, "client" | "modal" | "onLane" | "read">): () => void {
  let handle: ModalHandle | undefined
  onCleanup(() => handle?.close())
  return () => {
    handle?.close()
    createRoot((dispose) => {
      const model = createReclaimModel({ query: client.query, dispatch: client.dispatch, onLane, read }, () => opening.close())
      const opening = modal.replace(() => <ReclaimStorageModal model={model} />, { onKey: model.key, onClose: dispose })
      handle = opening
    })
  }
}
