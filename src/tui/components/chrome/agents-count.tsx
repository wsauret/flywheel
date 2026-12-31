/** @jsxImportSource @opentui/solid */
import { StyledText, fg as stFg } from "@opentui/core"
import type { AgentsHeader } from "../../../protocol/client/work/background-index.js"
import { bindStyledTextContent } from "../../context/find/reactive-text.js"
import { useTheme } from "../../context/theme.js"
import { displayWidth } from "../../terminal/text.js"
import { useHoverHighlight } from "../controls/use-hover-highlight.js"

/** The blank column on each side of the count. */
const PADDING = 1

const mark = (header: AgentsHeader): string => header.working > 0 ? "●" : "○"

/** The columns that the count takes, or none for a session without agents. */
export function agentsCountColumns(header: AgentsHeader | undefined): number {
  return header === undefined ? 0 : displayWidth(`${mark(header)} ${header.label}`) + 2 * PADDING
}

/** How many agents of a session work, on one row. A press opens the agents list (PI-INTERACTION-314). */
export function AgentsCount(props: { readonly header: AgentsHeader; readonly onOpen: () => void }) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  const content = () => new StyledText([
    stFg(props.header.working > 0 && !props.header.updating ? theme.primary : theme.textMuted)(mark(props.header)),
    stFg(props.header.working > 0 && !props.header.updating ? theme.text : theme.textMuted)(` ${props.header.label}`),
  ])
  return (
    <box height={1} flexShrink={0} paddingLeft={PADDING} paddingRight={PADDING} selectable={false}
      backgroundColor={hover.hovered() ? theme.backgroundRaised : undefined} {...hover.handlers}
      onMouseDown={(event) => { event.stopPropagation(); if (event.button === 0) props.onOpen() }}>
      <text ref={bindStyledTextContent(content)} selectable={false} wrapMode="none" />
    </box>
  )
}
