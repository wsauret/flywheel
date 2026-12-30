/** @jsxImportSource @opentui/solid */
import type { JSX } from "solid-js"
import type { ToolStreamingText } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import type { RuntimeConfigView } from "../../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import { createBlockDisclosureChannel, type BlockDisclosureChannel } from "../../../../../../src/tui/context/transcript/block-disclosure.js"
import type { RowProcessControls } from "../../../../../../src/tui/transcript/output-blocks/stop-affordance.js"
import type { ToolRenderEntry } from "../../../../../../src/tui/transcript/output-blocks/tool-entry-helpers.js"
import type { ToolRun } from "../../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import type { MutationEvidenceReader } from "../../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import type { CapturedFrame, ScrollBoxRenderable } from "@opentui/core"
import { processStatus } from "../../../../../helpers/runtime-views.js"

interface StreamingToolTextById {
  readonly [toolUseId: string]: ToolStreamingText
}

export interface RenderToolEntryOptions {
  tailCanGrow?: boolean
  interrupted?: boolean
  streamingToolText?: Readonly<StreamingToolTextById>
  height?: number
  width?: number
  managed?: () => ReadonlySet<string>
  held?: () => ReadonlySet<string>
  processorHeld?: () => ReadonlySet<string>
  onStop?: (toolUseId: string) => void
  onDetach?: (toolUseId: string) => void
  onHydrateBody?: (blockId: string) => void
  disclosure?: BlockDisclosureChannel
  config?: () => RuntimeConfigView | undefined
  evidenceReader?: MutationEvidenceReader
  scroll?: boolean
}

/** Render one ToolEntry under the providers the real transcript gives it. The
 *  block may be a signal accessor so a test can repave it mid-render. */
export async function renderToolEntry(block: ToolRenderEntry | (() => ToolRenderEntry), opts?: RenderToolEntryOptions) {
  const { ToolEntry } = await import("../../../../../../src/tui/transcript/output-blocks/tools/tool-entry.js")
  return renderInTranscript((createComponent) => createComponent(ToolEntry, {
    get block() { return typeof block === "function" ? block() : block },
    interrupted: opts?.interrupted,
    streamingToolText: opts?.streamingToolText,
    rowControls: rowControls(opts),
    onHydrateBody: opts?.onHydrateBody,
  }), opts)
}

/** Render several ToolEntry rows in one column, each owning its own evidence, so a
 *  test can observe one row's work or height against its neighbours. */
export async function renderToolEntries(blocks: readonly ToolRenderEntry[], opts?: RenderToolEntryOptions) {
  const { ToolEntry } = await import("../../../../../../src/tui/transcript/output-blocks/tools/tool-entry.js")
  return renderInTranscript(() => <box>
    {blocks.map(block => <ToolEntry block={block} rowControls={rowControls(opts)} onHydrateBody={opts?.onHydrateBody} />)}
  </box>, opts)
}

/** Render one run of folded tool calls the way the transcript folds them, so
 *  each row takes the presentation the run routes it to. */
export async function renderToolRun(run: ToolRun | (() => ToolRun), opts?: RenderToolEntryOptions) {
  const { ToolRunBlock } = await import("../../../../../../src/tui/transcript/output-blocks/tools/tool-run-block.js")
  return renderInTranscript((createComponent) => createComponent(ToolRunBlock, {
    get block() { return typeof run === "function" ? run() : run },
    get tailCanGrow() { return opts?.tailCanGrow ?? true },
    get streamingToolText() { return opts?.streamingToolText },
    processControls: rowControls(opts),
    onHydrateBody: opts?.onHydrateBody,
  }), opts)
}

/** Capture a group after its width settles, optionally clicking a row.
 *  `disclosed` seeds the store before the first frame. Each frame after
 *  the click waits for any retained file evidence the row requested. */
export async function captureToolRun(block: ToolRun, expandAtY?: number, width = 100, onHydrateBody?: (id: string) => void, onSpans?: (frame: CapturedFrame) => void, disclosed: { readonly [key: string]: boolean } = {}, evidence?: { readonly reader: MutationEvidenceReader; readonly settle: () => Promise<void> }): Promise<string> {
  const channel = createBlockDisclosureChannel()
  for (const [key, open] of Object.entries(disclosed)) channel.setDisclosure(key, open)
  const result = await renderToolRun(block, { width, height: 14, disclosure: channel, onHydrateBody, evidenceReader: evidence?.reader })
  try {
    await result.renderOnce()
    await result.renderOnce()
    if (expandAtY !== undefined) {
      await result.mockMouse.click(8, expandAtY)
      await result.mockMouse.moveTo(99, 13)
      for (let frame = 0; frame < (evidence ? 4 : 2); frame++) { await result.renderOnce(); await evidence?.settle() }
    }
    onSpans?.(result.captureSpans())
    return result.captureCharFrame()
  } finally {
    result.renderer.destroy()
  }
}

function rowControls(opts: RenderToolEntryOptions | undefined): RowProcessControls {
  return {
    status: () => processStatus({ held: opts?.held?.(), managed: opts?.managed?.(), processorHeld: opts?.processorHeld?.() }),
    onDetach: opts?.onDetach ?? (() => {}),
    onStop: opts?.onStop ?? (() => {}),
  }
}

async function renderInTranscript(content: (create: typeof import("solid-js/web").createComponent) => JSX.Element, opts: RenderToolEntryOptions | undefined) {
  const [{ testRender }, { createComponent }] = await Promise.all([
    import("../../../../../helpers/tui-render.js"),
    import("solid-js/web"),
  ])
  const [{ ThemeProvider }, { plainScroll, ScrollPreserveProvider }, { TickPoolProvider }, { BlockDisclosureProvider }, { RowWidthProvider }, { MutationEvidenceProvider }] = await Promise.all([
    import("../../../../../../src/tui/context/theme.js"),
    import("../../../../../../src/tui/context/transcript/scroll-preserve.js"),
    import("../../../../../../src/tui/context/tick-pool-context.js"),
    import("../../../../../../src/tui/context/transcript/block-disclosure.js"),
    import("../../../../../../src/tui/context/transcript/row-width.js"),
    import("../../../../../../src/tui/context/mutation-evidence.js"),
  ])

  let viewport: ScrollBoxRenderable | undefined
  const result = await testRender(
    // A fresh disclosure channel per render unless a remount test supplies the
    // transcript-owned channel whose state must survive row virtualization.
    () => createComponent(BlockDisclosureProvider, {
      value: opts?.disclosure ?? createBlockDisclosureChannel(),
      get children() {
        return createComponent(TickPoolProvider, {
          get children() {
            return createComponent(ScrollPreserveProvider, {
              value: plainScroll,
              get children() {
                return createComponent(ThemeProvider, {
                  mode: "dark",
                  config: opts?.config,
                  get children() {
                    return createComponent(RowWidthProvider, {
                      value: { width: () => opts?.width ?? 80, report: () => {} },
                      get children() {
                        return createComponent(MutationEvidenceProvider, {
                          reader: () => opts?.evidenceReader,
                          get children() {
                            if (!opts?.scroll) return content(createComponent)
                            return <scrollbox ref={(node) => { viewport = node }} height={opts.height ?? 32} width={opts.width ?? 80}>
                              {content(createComponent)}
                            </scrollbox>
                          },
                        })
                      },
                    })
                  },
                })
              },
            })
          },
        })
      },
    }),
    { width: opts?.width ?? 80, height: opts?.height ?? 32 },
  )
  return { ...result, scrollTo: (row: number) => viewport?.scrollTo(row), scrollTop: () => viewport?.scrollTop }
}

/** Resting frame of a 64-row render, as its non-blank lines: the mouse parks
 *  below the entry so the hover rail in the body gutter never enters the
 *  captured frame. */
export async function restingFrameLines(result: Awaited<ReturnType<typeof renderToolEntry>>): Promise<string[]> {
  await result.mockMouse.moveTo(79, 63)
  await result.renderOnce()
  return result.captureCharFrame()
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
}

/** An expanded file reads its patch after the click, so its bytes settle before the resting frame. */
export async function settledFrameLines(result: Awaited<ReturnType<typeof renderToolEntry>>, fixture: { settle(): Promise<void> }): Promise<string[]> {
  for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
  return restingFrameLines(result)
}
