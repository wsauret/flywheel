/** @jsxImportSource @opentui/solid */
import { Key } from "@solid-primitives/keyed"
import { useTheme } from "../../context/theme.js"
import { statsTokenLines, type UsageStatsSummary, type UsageToolStats } from "../../../protocol/modules/subscription-usage.js"

/** The same token readings for Stats and each model in it. */
export function UsageTokenLines(props: { summary: UsageStatsSummary; tools?: readonly UsageToolStats[] }) {
  const { theme } = useTheme()
  return <box flexDirection="column">
    <Key each={statsTokenLines(props.summary, props.tools)} by="label">{line =>
      <text fg={theme.text}>{`${line().label.padEnd(12)}  ${line().value}`}</text>
    }</Key>
  </box>
}