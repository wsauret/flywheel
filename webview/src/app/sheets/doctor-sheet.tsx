import { Key } from "@solid-primitives/keyed"
import { Index, onCleanup, Show } from "solid-js"
import { DOCTOR } from "../../../../src/protocol/client/modules/doctor.js"
import { newerOf } from "../../../../src/protocol/runtime/reading.js"
import { KERNEL_COMMAND_NAMES } from "../../../../src/protocol/commands/command-names.js"
import { createReading } from "../../client/reading/create-reading.js"
import { useClient } from "../client-context.js"
import { ReadingView, Sheet, SheetEmpty } from "./sheet.js"

/** One report per opening. A repeat check keeps the current sections and the reader's place. */
export function DoctorSheet() {
  const client = useClient()
  const check = new AbortController()
  onCleanup(() => check.abort())
  const report = createReading(client.connection, () => ({ key: "doctor", read: () => client.connection.query({ type: "doctorReport" }, { signal: check.signal }) }))
  const checking = () => (newerOf(report.held()) ?? report.held()).kind === "reading"
  const again = () => { if (!checking()) void report.refresh() }
  return (
    <Sheet title={KERNEL_COMMAND_NAMES.doctor} fill onClose={client.closeSheet} tools={
      <button class="ghost-text doctor-check" data-label={DOCTOR.again} aria-busy={checking()} aria-disabled={checking()} onClick={again}>
        <span>{checking() ? DOCTOR.checking : DOCTOR.again}</span>
      </button>
    }>
      <ReadingView of={report.held()} what="the report" onRetry={again}>{(sections) => <>
        <Show when={sections().length === 0}><SheetEmpty>{DOCTOR.unavailable}</SheetEmpty></Show>
        <Key each={sections()} by="title">{(section) => (
          <section class="doctor-section">
            <h3>{section().title}<Show when={section().attention}><span>{DOCTOR.attention}</span></Show></h3>
            <Show when={section().findings.length === 0}><div>{DOCTOR.empty}</div></Show>
            <Index each={section().findings}>{(line) => (
              <div><Index each={line().split("`")}>{(part, index) => index % 2 === 0 ? <>{part()}</> : <code>{part()}</code>}</Index></div>
            )}</Index>
            <Index each={section().details}>{(detail) => <div class="sheet-row-detail">{detail()}</div>}</Index>
          </section>
        )}</Key>
      </>}</ReadingView>
    </Sheet>
  )
}
