/** @jsxImportSource @opentui/solid */
import { StyledText, fg as stFg } from "@opentui/core"
import type { AgentsHeader } from "../../../protocol/client/work/background-index.js"
import { bindStyledTextContent } from "../../context/find/reactive-text.js"
import type { TuiTheme } from "../../context/theme/tui-theme.js"
import { useTheme } from "../../context/theme.js"
import { useHoverHighlight } from "../controls/use-hover-highlight.js"

/** The blank column on each side of the count. */
const PADDING = 1

const mark = (header: AgentsHeader): string => header.working > 0 ? "●" : "○"

/** The count as it fits in a single line. */
export function agentsCountText(header: AgentsHeader): string {
  return `${mark(header)} ${header.label}`
}

/** The same label in the prompt border and when a question or a read-only view replaces it. */
export function agentsCountChunks(theme: TuiTheme, header: AgentsHeader) {
  const active = header.working > 0 && !header.updating
  return [stFg(active ? theme.primary : theme.textMuted)(mark(header)), stFg(active ? theme.text : theme.textMuted)(` ${header.label}`)]
}

/** How many agents of a session work, on one row. A press opens the agents list (PI-INTERACTION-314). */
export function AgentsCount(props: { readonly header: AgentsHeader; readonly onOpen: () => void }) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  const content = () => new StyledText(agentsCountChunks(theme, props.header))
  return (
    <box height={1} flexShrink={0} paddingLeft={PADDING} paddingRight={PADDING} selectable={false}
      backgroundColor={hover.hovered() ? theme.backgroundRaised : undefined} {...hover.handlers}
      onMouseDown={(event) => { event.stopPropagation(); if (event.button === 0) props.onOpen() }}>
      <text ref={bindStyledTextContent(content)} selectable={false} wrapMode="none" />
    </box>
  )
}
