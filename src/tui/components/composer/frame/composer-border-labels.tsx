import { RGBA, fg as stFg, type TextChunk } from "@opentui/core"
import { useSpinnerFrame } from "@tui/components/activity/use-spinner-frame"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { chunksLength } from "@tui/terminal/text-attributes.js"
import { displayWidth, truncateToWidth } from "@tui/terminal/text.js"
import type { Accessor } from "solid-js"
import { createMemo } from "solid-js"
import { keyHintText, PROMPT_LABEL_SEPARATOR } from "./key-hint-row-state.js"
import type { ModuleRowAction } from "../../../../protocol/protocol-module.js"
import type { ComposerBorderLayout } from "./composer-border-layout.js"
import { agentsCountChunks, agentsCountText } from "../../chrome/agents-count.js"
import { IDLE_STATUS, statusLineParts, statusLineWidth } from "../../activity/spinner-status-animation.js"
import type { SpinnerStatus, StatusAction } from "../../activity/spinner-status-model.js"

function lerpRgba(a: RGBA, b: RGBA, t: number): RGBA {
  const s = 1 - t
  return RGBA.fromInts(
    Math.round(a.r * 255 * s + b.r * 255 * t),
    Math.round(a.g * 255 * s + b.g * 255 * t),
    Math.round(a.b * 255 * s + b.b * 255 * t),
  )
}

interface PromptStatusChunksProps {
  theme: TuiTheme
  status: Accessor<SpinnerStatus | null>
  agents: Accessor<ComposerBorderLayout["agents"]>
  maxWidth: Accessor<number>
}

interface PromptBorderChunksDeps {
  theme: TuiTheme
  layout: Accessor<ComposerBorderLayout>
  lineWidth: Accessor<number>
  status: Accessor<SpinnerStatus | null>
}

export type ComposerControlAction = "update" | "model" | "sessions" | "new" | "close" | "switch" | StatusAction | "resume" | "run" | "chat"
export type ComposerControlLabel = "topRight" | "bottomLeft" | "bottomRight"

export interface ComposerBorderControl {
  readonly action: ComposerControlAction | ModuleRowAction
  readonly label: ComposerControlLabel
  readonly offset: number
  readonly chunks: readonly TextChunk[]
}

function createPromptStatusDisplay(props: PromptStatusChunksProps) {
  const spinnerFrame = useSpinnerFrame(() => props.status()?.indicator === "spinner")

  const verbColor = createMemo((): RGBA => {
    const s = props.status()
    const base = props.theme.text
    if (!s || s.colorMode === "normal") return base
    const target = s.colorMode === "stalled" ? props.theme.error : props.theme.warning
    return lerpRgba(base, target, s.intensity)
  })

  const partColor = (part: { tone: "status" | "metadata" | "muted" | "border" }): RGBA => {
    if (part.tone === "status") return verbColor()
    if (part.tone === "metadata") return props.theme.textSubtle
    if (part.tone === "border") return props.theme.border
    return props.theme.textMuted
  }

  const display = createMemo(() => {
    const maxWidth = props.maxWidth()
    if (maxWidth <= 0) return { chunks: [], controls: [] }
    const agents = props.agents()
    const status = props.status() ?? (agents && IDLE_STATUS)
    if (!status) return { chunks: [], controls: [] }

    let parts = statusLineParts(status, agents && agentsCountText(agents))
    // Drop each separator with its metadata, then the optional rule fill
    // after a short verb. A narrow prompt still shows the spinner.
    while (parts.length > 1) {
      const overflow = 2 + parts.reduce((sum, part) => sum + (part.truncate ? displayWidth(part.text) : part.text.length), 0) - maxWidth
      if (overflow <= 0) break
      const last = parts.at(-1)
      if (last?.action === "agents") {
        // Drop the rule and excess spaces before shortening the wait.
        const count = last.text.trimEnd()
        const room = maxWidth - count.length - 3
        const verb = truncateToWidth(status.verb.trim(), room, "…")
        parts = [{ text: ` ${verb}`, tone: "status" }, { ...last, text: count }]
        break
      }
      if (last?.truncate) {
        const room = displayWidth(last.text) - overflow - 2
        if (room > 1) {
          last.text = ` ${truncateToWidth(last.text.trim(), room, "…")} `
          break
        }
      }
      parts = parts.slice(0, parts.length === 2 ? -1 : -2)
    }

    const textChunks: TextChunk[] = [
      stFg(props.theme.textMuted)(" "),
      stFg(verbColor())(status.indicator === "circle" ? "◌" : spinnerFrame()),
    ]
    const controls: ComposerBorderControl[] = []
    let offset = 2
    for (const part of parts) {
      if (part.action === "agents" && agents) {
        const count = agentsCountChunks(props.theme, agents)
        controls.push({ action: "agents", label: "bottomLeft", offset: offset + 1, chunks: count })
        textChunks.push(stFg(props.theme.border)(" "), ...count)
        if (part.text.endsWith(" ")) textChunks.push(stFg(props.theme.border)(" "))
        offset += part.text.length
        continue
      }
      const chunk = stFg(partColor(part))(part.text)
      textChunks.push(chunk)
      if (part.action) {
        const text = part.text.trim()
        controls.push({
          action: part.action,
          label: "bottomLeft",
          offset: offset + part.text.indexOf(text),
          chunks: [stFg(partColor(part))(text)],
        })
      }
      offset += chunksLength([chunk])
    }

    const width = chunksLength(textChunks)
    if (width <= maxWidth) return { chunks: textChunks, controls }
    // Give up the inset before the spinner rather than lose the whole verb.
    if (width === maxWidth + 1 && parts.length === 1) return { chunks: textChunks.slice(1), controls }
    return { chunks: maxWidth >= 3 ? [...textChunks.slice(0, 2), stFg(props.theme.textMuted)(" ")] : [], controls: [] }
  })
  return display
}

/** Update alert, the count of other chats that wait, module labels, then the model: the alert leads because it asks
 *  for an action, and the model sits at the corner where the eye settles. */
function promptTopRightLabel(theme: TuiTheme, layout: ComposerBorderLayout) {
  const { update, modelLabel, composerStatus, needsYouLabel } = layout
  const segments: BorderSegment[] = []
  if (update) segments.push({ action: "update", chunks: [stFg(theme[update.tone])(update.label)] })
  if (needsYouLabel) segments.push({ action: "sessions", chunks: [stFg(theme.warning)(needsYouLabel)] })
  const toneColor = (tone: "warning" | "success" | undefined) => tone === "warning" ? theme.warning : tone === "success" ? theme.success : theme.textMuted
  for (const label of composerStatus ?? []) {
    const chunks = [stFg(toneColor(label.tone))(label.text)]
    if (label.suffix) chunks.push(stFg(theme.textMuted)(" "), stFg(toneColor(label.suffix.tone))(label.suffix.text))
    segments.push({ ...(label.action ? { action: label.action } : {}), chunks })
  }
  if (modelLabel) segments.push({ action: "model", chunks: [stFg(theme.textMuted)(modelLabel)] })
  return joinBorderLabels(theme, "topRight", segments)
}

interface BorderSegment {
  action?: ComposerBorderControl["action"]
  chunks: TextChunk[]
}

function joinBorderLabels(theme: TuiTheme, label: "topRight" | "bottomRight", segments: BorderSegment[]) {
  if (segments.length === 0) return { chunks: [], controls: [] }
  const joined: TextChunk[] = [stFg(theme.border)(" ")]
  const controls: ComposerBorderControl[] = []
  let offset = 1
  for (const [index, segment] of segments.entries()) {
    if (index > 0) {
      joined.push(stFg(theme.border)(PROMPT_LABEL_SEPARATOR))
      offset += PROMPT_LABEL_SEPARATOR.length
    }
    if (segment.action) controls.push({ action: segment.action, label, offset, chunks: segment.chunks })
    joined.push(...segment.chunks)
    offset += chunksLength(segment.chunks)
  }
  joined.push(stFg(theme.border)(" "))
  return { chunks: joined, controls }
}

/** The clickable bottom-right hints, by the label each one shows. */
const hintLabelActions = new Map<string, ComposerBorderControl["action"]>([["new", "new"], ["close tab", "close"], ["switch", "switch"], ["resume", "resume"], ["run", "run"], ["back", "chat"]])

function promptHintsDisplay(theme: TuiTheme, layout: ComposerBorderLayout) {
  const segments = layout.hints.map<BorderSegment>((hint) => {
    const action = hint === layout.sessionsClickHint ? "sessions" : hintLabelActions.get(hint.label)
    return { ...(action ? { action } : {}), chunks: [stFg(theme.textMuted)(keyHintText(hint))] }
  })
  return joinBorderLabels(theme, "bottomRight", segments)
}

export function createPromptBorderChunks(deps: PromptBorderChunksDeps) {
  const topRight = createMemo(() => promptTopRightLabel(deps.theme, deps.layout()))
  const verb = createMemo(() => deps.status()?.verb ?? IDLE_STATUS.verb)
  const bottomRight = createMemo(() => {
    const layout = deps.layout()
    const hints = promptHintsDisplay(deps.theme, layout)
    if (layout.agents && hints.chunks.length) {
      // Named waits can exceed the ordinary verb reservation. Shell mode also supplies its own hints.
      const needed = statusLineWidth({ ...IDLE_STATUS, verb: verb() }, agentsCountText(layout.agents))
      if (needed + chunksLength(hints.chunks) > deps.lineWidth() - 4) return { chunks: [], controls: [] }
    }
    return hints
  })
  const statusMaxWidth = createMemo(() => Math.max(0, deps.lineWidth() - chunksLength(bottomRight().chunks) - 4))
  const topRightChunks = () => topRight().chunks
  const bottomLeft = createPromptStatusDisplay({ theme: deps.theme, status: deps.status, agents: () => deps.layout().agents, maxWidth: statusMaxWidth })
  const bottomLeftChunks = () => bottomLeft().chunks
  const bottomRightChunks = () => bottomRight().chunks
  const controls = createMemo(() => [...topRight().controls, ...bottomLeft().controls, ...bottomRight().controls])
  return {
    topRightChunks,
    bottomLeftChunks,
    bottomRightChunks,
    controls,
  }
}
