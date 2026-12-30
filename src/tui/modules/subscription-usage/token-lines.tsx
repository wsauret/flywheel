/** @jsxImportSource @opentui/solid */
import { Key } from "@solid-primitives/keyed"
import { useTheme } from "../../context/theme.js"
import { statsTokenLines, type UsageStatsSummary, type UsageToolStats } from "../../../protocol/modules/subscription-usage.js"

/** The same token readings for Stats and each model in it. `masked` gives what a value shows as, which hides it while the
 *  reading of another session stands in. */
export function UsageTokenLines(props: { summary: UsageStatsSummary; tools?: readonly UsageToolStats[]; masked: (text: string) => string }) {
  const { theme } = useTheme()
  return <box flexDirection="column">
    <Key each={statsTokenLines(props.summary, props.tools)} by="label">{line =>
      <text fg={theme.text}>{`${line().label.padEnd(12)}  ${props.masked(line().value)}`}</text>
    }</Key>
  </box>
}