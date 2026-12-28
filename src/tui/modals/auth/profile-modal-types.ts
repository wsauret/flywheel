import type { FilteredResult } from "../../components/modal/select/modal-select-types.js"

export interface ProfileModalResult extends FilteredResult<string> {
  readonly scopeFor?: string
  readonly warning?: string
}
