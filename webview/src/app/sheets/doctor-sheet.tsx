import { Key } from "@solid-primitives/keyed"
import { createResource, Index, onCleanup, Show } from "solid-js"
import { DOCTOR, readDoctor } from "../../../../src/protocol/client/modules/doctor.js"
import { KERNEL_COMMAND_NAMES } from "../../../../src/protocol/commands/command-names.js"
import { describeFailure } from "../../client/format/failure-message.js"
import { useClient } from "../client-context.js"
import { Sheet } from "./sheet.js"

/** One report per opening. A repeat check keeps the current sections and the reader's place. */
export function DoctorSheet() {
  const client = useClient()
  const check = new AbortController()
  onCleanup(() => check.abort())
  const [report, { refetch }] = createResource((_: true, { value }): ReturnType<typeof readDoctor> => readDoctor(client.connection, check.signal, value))
  const sections = () => report.latest?.value
  const refreshing = () => report.loading && !!sections()?.length
  const status = () => {
    if (report.loading) return DOCTOR.checking
    const error = report.latest?.error
    if (error) return `Could not check: ${describeFailure(error)}`
    return sections()?.length === 0 ? DOCTOR.unavailable : ""
  }
  return (
    <Sheet title={KERNEL_COMMAND_NAMES.doctor} onClose={client.closeSheet} tools={
      <button class="ghost-text doctor-check" data-label={DOCTOR.again} aria-busy={report.loading} aria-disabled={report.loading} onClick={() => { if (!report.loading) void refetch() }}>
        <span>{refreshing() ? DOCTOR.checking : DOCTOR.again}</span>
      </button>
    }>
      <div class={refreshing() ? "visually-hidden" : "doctor-status"} role="status">{status()}</div>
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
    </Sheet>
  )
}
