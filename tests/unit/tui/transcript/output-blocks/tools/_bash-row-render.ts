import { testRender } from "@opentui/solid"
import { createComponent } from "solid-js/web"
import type { ToolEntry, ToolStreamingText } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { processStatus } from "../../../../../helpers/runtime-views.js"

export const CWD = "/workspace"

/** Presentation always comes from the resolver, so a row fixture cannot claim a
 *  presentation the projectors would not produce. */
export const bashPresentation = (command: string) => resolveToolRowPresentation("bash", { command }, CWD).presentation

interface StreamingToolTextById {
  readonly [toolUseId: string]: ToolStreamingText
}

interface RenderBashRowOptions {
  streamingToolText?: Readonly<StreamingToolTextById> | (() => Readonly<StreamingToolTextById>)
  height?: number
  width?: number
  managed?: () => ReadonlySet<string>
  held?: () => ReadonlySet<string>
  processorHeld?: () => ReadonlySet<string>
  onStop?: (toolUseId: string) => void
  onDetach?: (toolUseId: string) => void
  onHydrateBody?: (blockId: string) => void
  hideVerb?: boolean
  hideOutput?: boolean
}

/** Renders one bash ToolRow with its providers, as a grouped run shows it. */
export async function renderBashRow(
  tool: ToolEntry | (() => ToolEntry) = {
    kind: "tool",
    id: "bash-row",
    name: "bash",
    presentation: bashPresentation("bun run test"),
    status: "completed",
    content: "line one\nline two",
    timestamp: Date.now(),
  },
  opts?: RenderBashRowOptions,
) {
  const [{ ToolRow }, { ThemeProvider }, { ScrollPreserveProvider }, { BlockDisclosureProvider, createBlockDisclosureChannel }] = await Promise.all([
    import("../../../../../../src/tui/transcript/output-blocks/tools/tool-row.js"),
    import("../../../../../../src/tui/context/theme.js"),
    import("../../../../../../src/tui/context/transcript/scroll-preserve.js"),
    import("../../../../../../src/tui/context/transcript/block-disclosure.js"),
  ])

  return testRender(
    // A fresh disclosure channel per render: disclosure is keyed by durable
    // block identity, so tests reusing block ids must not share state.
    () => createComponent(BlockDisclosureProvider, {
      value: createBlockDisclosureChannel(),
      get children() {
        return createComponent(ScrollPreserveProvider, {
          value: (fn: () => void) => fn(),
          get children() {
            return createComponent(ThemeProvider, {
              mode: "dark",
              get children() {
                return createComponent(ToolRow, {
                  get tool() { return typeof tool === "function" ? tool() : tool },
                  get streamingToolText() { return typeof opts?.streamingToolText === "function" ? opts.streamingToolText() : opts?.streamingToolText },
                  rowControls: {
                    status: () => processStatus({ held: opts?.held?.(), managed: opts?.managed?.(), processorHeld: opts?.processorHeld?.() }),
                    onDetach: opts?.onDetach ?? (() => {}),
                    onStop: opts?.onStop ?? (() => {}),
                  },
                  onHydrateBody: opts?.onHydrateBody,
                  hideStatusIcon: true,
                  hideVerb: opts?.hideVerb ?? true,
                  hideOutput: opts?.hideOutput,
                  padLeft: 0,
                  connector: "└ ",
                  availWidth: opts?.width ?? 80,
                })
              },
            })
          },
        })
      },
    }),
    { width: opts?.width ?? 80, height: opts?.height ?? 8 },
  )
}
