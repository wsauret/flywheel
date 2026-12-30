import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { currentOf, newerOf, shownOf } from "../../../../src/protocol/runtime/reading.js"
import { describeReclaimOutcome, describeReclaimRun, RECLAIM_LABELS, RECLAIM_STORAGE_COMMAND_NAME, reclaimOutcomeLabel, storageDomain, type StorageReclaimResult } from "../../../../src/protocol/modules/reclaim-storage.js"
import { formatStorageBytes, type StorageReclaimPreview } from "../../../../src/protocol/store-reclaim.js"
import { useClient } from "../../app/client-context.js"
import { ReadingView, Sheet, SheetEmpty, SheetRow } from "../../app/sheets/sheet.js"
import { describeFailure } from "../../client/format/failure-message.js"
import { createReading } from "../../client/reading/create-reading.js"
import "./sheet.css"

const NO_STORE = "This project holds no Flywheel store, or no Flywheel service serves it."
const STARTED = "Reclaiming storage. The project opens again when it is done."

/** Reclaim storage: what the rebuild gives back and needs, read when the
 *  sheet opens and again whenever the live view moves, and the one
 *  confirmation that starts it. A started run closes the project, so the
 *  connection drops and reattaches after the answer, and the run's outcome
 *  then reaches the view. */
export function ReclaimStorageSheet() {
  const client = useClient()
  const [pending, setPending] = createSignal(false)
  const [started, setStarted] = createSignal(false)
  const [failure, setFailure] = createSignal("")
  let disposed = false
  onCleanup(() => { disposed = true })
  const live = () => !disposed && !client.signal.aborted

  const view = () => client.state().modules[storageDomain.domain] ?? undefined
  // A maintenance job's report or a run's end moves the view.
  const preview = createReading<StorageReclaimPreview>(client.connection, () => {
    const { usage, lastReclaim } = view() ?? {}
    return { key: "store", revision: `${usage?.storeBytes}/${usage?.reclaimableBytes}/${lastReclaim?.at}`, read: () => client.connection.query({ type: "storage.reclaimPreview" }) }
  })
  const lastReclaim = () => view()?.lastReclaim ?? null
  // A run that this sheet started is over once a run's end is published.
  createEffect(on(createMemo(() => lastReclaim()?.at), () => setStarted(false), { defer: true }))
  const shown = () => shownOf(preview.held()) ?? null
  const confirmable = () => { const current = shown(); return current !== null && current.refusal === undefined }
  /** The sizes on screen are the store's. A run waits until a reread that runs or failed says so again. */
  const settled = () => currentOf(preview.held()) !== undefined && newerOf(preview.held()) === undefined

  const reclaim = async () => {
    if (pending() || started() || !settled()) return
    setPending(true)
    setFailure("")
    let result: StorageReclaimResult
    try {
      result = await client.connection.dispatch({ type: "storage.reclaim" })
    } catch (cause) {
      result = { ok: false, error: describeFailure(cause) }
    }
    if (!live()) return
    setPending(false)
    setStarted(result.ok)
    setFailure(result.ok ? "" : result.error)
  }

  // Built once, so the footer keeps this node while its state changes. A run holds the button without the native
  // attribute, which would take the focus from it.
  const confirm = <button class={shown()?.reclaimableBytes ? "primary" : "secondary"} aria-disabled={pending() || started() || !settled() || undefined} aria-busy={pending() || undefined} onClick={() => { void reclaim() }}>{RECLAIM_STORAGE_COMMAND_NAME}</button>

  return (
    <Sheet title={RECLAIM_STORAGE_COMMAND_NAME} fill onClose={client.closeSheet} footer={confirmable() ? confirm : undefined}>
      <div class="reclaim-storage">
        <ReadingView of={preview.held()} what="the store size" onRetry={() => { void preview.refresh() }}>{(read) => (
          <Show when={read()} fallback={<SheetEmpty>{NO_STORE}</SheetEmpty>}>{(sizes) => <>
            <div>
              <SheetRow label={RECLAIM_LABELS.store} value={formatStorageBytes(sizes().storeBytes)} />
              <SheetRow label={RECLAIM_LABELS.reclaimable} value={formatStorageBytes(sizes().reclaimableBytes)} />
              <SheetRow label={RECLAIM_LABELS.free} value={sizes().freeBytes < sizes().neededBytes ? `${formatStorageBytes(sizes().freeBytes)} (needs ${formatStorageBytes(sizes().neededBytes)})` : formatStorageBytes(sizes().freeBytes)} />
              <Show when={lastReclaim()}>{(last) => <SheetRow label="Last run" value={reclaimOutcomeLabel(last().outcome)} detail={describeReclaimOutcome(last().outcome)} />}</Show>
            </div>
            <Show when={sizes().refusal}>{reason => <p class="reclaim-storage-warning">{reason()}</p>}</Show>
            <p>{describeReclaimRun(sizes())}</p>
          </>}</Show>
        )}</ReadingView>
        <p role="status" aria-live="polite" aria-busy={pending() || undefined}>{started() ? STARTED : ""}</p>
        <Show when={failure()}><p class="reclaim-storage-error" role="alert">{failure()}</p></Show>
      </div>
    </Sheet>
  )
}
