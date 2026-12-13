import { type Accessor, createSignal } from "solid-js"
import { settingRowId } from "../../../../../orchestration/config/schema/setting-definitions.js"
import { configProblemText } from "../../../../../protocol/client/runtime/copy/config-problem-copy.js"
import type { RuntimeConfigDiagnostic, RuntimeConfigStatusView } from "../../../../../protocol/settings/runtime-config-protocol-types.js"
import type { SettingsRow } from "../../../../modals/settings/settings-modal-types.js"

/** Marks the row whose authored value has a configuration problem, with
 *  what the problem means for the value in force. */
export function annotateConfigDiagnostic(
  row: SettingsRow,
  diagnostics: readonly RuntimeConfigDiagnostic[],
  status: RuntimeConfigStatusView,
): SettingsRow {
  const diagnostic = diagnostics.find((candidate) => settingRowId({ id: candidate.settingId }) === row.id)
  return diagnostic === undefined ? row : { ...row, warning: configProblemText(diagnostic.reason, status) }
}

interface WriteRefusal { readonly revision: number | undefined; readonly message: string }

/** The writes the runtime refused, one for each row. A refusal holds only for
 *  the configuration revision it was refused at: the next publication, from a
 *  later save here or a repair of the file elsewhere, retires it. So the row
 *  keeps a mark after the error toast leaves, until the person acts. */
export function createWriteRefusals(revision: Accessor<number | undefined>) {
  const [refusals, setRefusals] = createSignal<ReadonlyMap<string, WriteRefusal>>(new Map())
  return {
    record(rowId: string, message: string): void {
      setRefusals((current) => new Map(current).set(rowId, { revision: revision(), message: `Not saved: ${message}` }))
    },
    annotate(row: SettingsRow): SettingsRow {
      const refusal = refusals().get(row.id)
      return refusal === undefined || refusal.revision !== revision() ? row : { ...row, warning: refusal.message }
    },
  }
}
