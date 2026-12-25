/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { Show } from "solid-js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"

/** The length of a hidden field's text, under the field: a long secret scrolls out of view, so its marks alone do not
 *  tell a whole paste from a part of one. Nothing for an empty field or one that shows its text. */
export function MaskedLength(props: { presentation: TextEditorPresentation }) {
  const { theme } = useTheme()
  const length = () => props.presentation.masked ? props.presentation.value.length : 0
  return <Show when={length() > 0}><text fg={theme.textMuted}>{`${length()} ${length() === 1 ? "character" : "characters"}`}</text></Show>
}
