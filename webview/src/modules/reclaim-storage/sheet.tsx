import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { answerOrRecord } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { currentOf, newerOf, shownOf } from "../../../../src/protocol/runtime/reading.js"
import { describeReclaimOutcome, describeReclaimPress, describeReclaimRun, RECLAIM_LABELS, RECLAIM_STORAGE_COMMAND_NAME, reclaimOutcomeLabel, reclaimSettled, runReclaim, storageDomain, type ReclaimRun } from "../../../../src/protocol/modules/reclaim-storage.js"
import { formatStorageBytes, type StorageReclaimPreview } from "../../../../src/protocol/store-reclaim.js"
import { useClient } from "../../app/client-context.js"
import { ReadingView, Sheet, SheetEmpty, SheetRow } from "../../app/sheets/sheet.js"
import { describeFailure } from "../../client/format/failure-message.js"
import { createReading } from "../../client/reading/create-reading.js"
import "./sheet.css"

const NO_STORE = "This project holds no Flywheel store, or no Flywheel service serves it."

/** Reclaim storage: what the rebuild gives back and needs, read when the
 *  sheet opens and again whenever the live view moves, and the one
 *  confirmation that starts it. A started run closes the project, so the
 *  connection drops and reattaches, and the run's outcome then reaches the
 *  view. */
export function ReclaimStorageSheet() {
  const client = useClient()
  const [run, setRun] = createSignal<ReclaimRun>()
  const closed = new AbortController()
  onCleanup(() => { closed.abort() })
  const lifetime = AbortSignal.any([closed.signal, client.signal])
  /** No answer yet, so the button waits. */
  const pending = () => run()?.kind === "sending" || run()?.kind === "checking"
  const underWay = () => pending() || run()?.kind === "started"
  const failure = () => { const current = run(); return current?.kind === "failed" || current?.kind === "unknown" ? describeReclaimPress(current) : "" }
  const progress = () => { const current = run(); return current?.kind === "checking" || current?.kind === "started" ? describeReclaimPress(current) : "" }

  const view = () => client.state().modules[storageDomain.domain] ?? undefined
  // A maintenance job's report or a run's end moves the view.
  const preview = createReading<StorageReclaimPreview>(client.connection, () => {
    const { usage, lastReclaim } = view() ?? {}
    return { key: "store", revision: `${usage?.storeBytes}/${usage?.reclaimableBytes}/${lastReclaim?.at}`, read: () => client.connection.query({ type: "storage.reclaimPreview" }) }
  })
  const lastReclaim = () => view()?.lastReclaim ?? null
  // A newer run ends what this sheet says of its own.
  createEffect(() => { if (reclaimSettled(run(), lastReclaim()?.at ?? null)) setRun(undefined) })
  const shown = () => shownOf(preview.held()) ?? null
  const confirmable = () => { const current = shown(); return current !== null && current.refusal === undefined }
  /** The sizes on screen are the store's. A run waits until a reread that runs or failed says so again. */
  const settled = () => currentOf(preview.held()) !== undefined && newerOf(preview.held()) === undefined

  const reclaim = () => {
    if (underWay() || !settled()) return
    const show = (next: ReclaimRun | undefined) => { if (!lifetime.aborted) setRun(next) }
    runReclaim(client.connection, lastReclaim()?.at ?? null, (command) => answerOrRecord(client.connection, command, lifetime), show)
      .then(show, (cause: unknown) => { show({ kind: "failed", error: describeFailure(cause) }) })
  }

  // Built once, so the footer keeps this node while its state changes. A run holds the button without the native
  // attribute, which would take the focus from it.
  const confirm = <button class={shown()?.reclaimableBytes ? "primary" : "secondary"} aria-disabled={underWay() || !settled() || undefined} aria-busy={pending() || undefined} onClick={reclaim}>{RECLAIM_STORAGE_COMMAND_NAME}</button>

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
        <p role="status" aria-live="polite" aria-busy={pending() || undefined}>{progress()}</p>
        <Show when={failure()}><p class="reclaim-storage-error" role="alert">{failure()}</p></Show>
      </div>
    </Sheet>
  )
}
