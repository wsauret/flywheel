/** @jsxImportSource @opentui/solid */

import type { Accessor, JSX, ParentProps } from "solid-js"
import { createEffect, createSignal, on, onCleanup, Show, untrack } from "solid-js"
import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core"
import type { DiffColorMode } from "../../../orchestration/config/schema/schema.js"
import { QuestionImagesProvider } from "../../context/attachment-images.js"
import { ClientExtensionsProvider } from "../../context/agent-cards/client-extensions.js"
import { SubagentControlsProvider } from "../../context/agent-cards/subagent-controls.js"
import { NavigationProvider } from "../../context/navigation.js"
import { TranscriptRows } from "../../transcript/output-blocks/transcript-rows.js"
import { useTheme } from "../../context/theme.js"
import { plainScroll, ScrollPreserveProvider } from "../../context/transcript/scroll-preserve.js"
import { BlockDisclosureProvider, createBlockDisclosureChannel } from "../../context/transcript/block-disclosure.js"
import type { SessionPreviewReader, SessionPreviewState } from "./use-session-preview.js"
import { createMountedRowRegistry } from "../../transcript/output-window/output-window-scroll.js"
import { patchScrollBoxLayoutHooks } from "../../components/modal/scroll/scrollbox-layout-hooks.js"
import { blockIdentity } from "../../../protocol/transcript/block-identity.js"
import type { PresentedTerminalRow } from "../../transcript/output-blocks/visible-output-blocks.js"

interface SessionPreviewPaneProps {
  /** The identity of the chat that shows. */
  readonly subject: string
  /** The id of the chat's project, where its links lead. */
  readonly project: string
  /** Whether another project is in front, whose controls and images do not reach the chat. */
  readonly foreign: boolean
  /** Follows a link in a project. */
  readonly onFollowLink: (project: string, uri: string) => void
  readonly preview: SessionPreviewState
  readonly width: number
  readonly height: number
  readonly showThinking?: boolean
  readonly diffColors?: Accessor<DiffColorMode>
  readonly onReader?: (reader: SessionPreviewReader | undefined) => void
}

/** The messages of a chat to read only, at their newest output. */
export function SessionPreviewPane(props: SessionPreviewPaneProps): JSX.Element {
  return (
    <box width={props.width} height={props.height} flexDirection="column">
      <Show when={props.subject} keyed>
        {(_id) => {
          // A link is followed once the list closed, when no row is selected any more.
          const [initialProject, initiallyForeign] = untrack(() => [props.project, props.foreign] as const)
          const followLink = (uri: string): void => { props.onFollowLink(initialProject, uri) }
          return (
            <NavigationProvider value={followLink}>
              {initiallyForeign ? <OutsideProject><PreviewTranscript {...props} /></OutsideProject> : <PreviewTranscript {...props} />}
            </NavigationProvider>
          )
        }}
      </Show>
    </box>
  )
}

/** Takes away what the project in front gives its transcripts. */
function OutsideProject(props: ParentProps): JSX.Element {
  return (
    <SubagentControlsProvider value={undefined}><ClientExtensionsProvider value={[]}><QuestionImagesProvider value={undefined}>
      {props.children}
    </QuestionImagesProvider></ClientExtensionsProvider></SubagentControlsProvider>
  )
}

function PreviewTranscript(props: SessionPreviewPaneProps): JSX.Element {
  const { theme } = useTheme()
  const disclosure = createBlockDisclosureChannel()
  const registry = createMountedRowRegistry()
  const rows = new Map<number, { el: BoxRenderable; block: Accessor<PresentedTerminalRow> }>()
  const [scrollbox, setScrollbox] = createSignal<ScrollBoxRenderable>()
  let nextKey = 0
  let anchor: { key: number; offset: number; text: ReturnType<typeof registry.captureText> } | undefined
  let placedOffset = 0
  let frameExtent = 0
  let viewportWidth = 0
  let viewportHeight = 0
  // Tables and code get their height after the first frame, so the newest
  // output stays in view until the person scrolls.
  let followsEnd = true
  untrack(() => props.onReader?.(undefined))
  onCleanup(() => props.onReader?.(undefined))
  createEffect(on(scrollbox, scroll => {
    if (scroll) onCleanup(patchScrollBoxLayoutHooks(scroll, { onFrame: () => untrack(() => frame(scroll)) }))
  }))

  function frame(scroll: ScrollBoxRenderable): void {
    const ordered = [...rows.entries()].sort((a, b) => a[1].el.getLayout().top - b[1].el.getLayout().top)
    if (ordered.length === 0) return
    if (scroll.content.height <= 0 || scroll.viewport.height <= 0) return
    const reflow = scroll.scrollHeight !== frameExtent || scroll.viewport.width !== viewportWidth || scroll.viewport.height !== viewportHeight
    frameExtent = scroll.scrollHeight
    if (!reflow && scroll.scrollTop !== placedOffset) followsEnd = false
    if (followsEnd) scroll.scrollTo(Math.max(0, scroll.content.height - scroll.viewport.height))
    else if (anchor && (reflow || scroll.scrollTop === placedOffset)) {
      const top = rows.get(anchor.key)?.el.getLayout().top
      if (top !== undefined) scroll.scrollTo((anchor.text ? registry.resolveText(anchor.key, anchor.text) : undefined) ?? top + anchor.offset)
    } else anchor = undefined

    if (!anchor || !rows.has(anchor.key)) {
      const first = ordered.find(([, row]) => {
        const box = row.el.getLayout()
        return box.top + box.height > scroll.scrollTop
      })
      if (first) anchor = {
        key: first[0], offset: scroll.scrollTop - first[1].el.getLayout().top,
        text: registry.captureText(first[0], scroll.scrollTop),
      }
    }
    placedOffset = scroll.scrollTop
    viewportWidth = scroll.viewport.width
    viewportHeight = scroll.viewport.height
    const visible = ordered.flatMap(([, row]) => {
      const box = row.el.getLayout()
      if (box.top + box.height <= scroll.scrollTop || box.top >= scroll.scrollTop + scroll.viewport.height) return []
      const block = row.block()
      return block.kind === "toolRun" ? block.children.map(child => child.disclosureId ?? blockIdentity(child)) : [blockIdentity(block)]
    })
    if (visible.length > 0) {
      const blocks = props.preview.blocks
      const first = blocks.findIndex(block => blockIdentity(block) === visible[0])
      props.onReader?.({ kind: "residentSpan", blockIds: visible, candidates: blocks.slice(Math.max(0, first - 8), first).toReversed().map(blockIdentity) })
    }
  }

  return <Show when={props.preview.blocks.length > 0} fallback={
    <Show when={props.preview.status !== "idle"}>
      <text fg={theme.textMuted} wrapMode="word">{
        props.preview.status === "unavailable" ? props.preview.unavailable?.message ?? "Preview unavailable"
          : props.preview.status === "ready" ? "No messages to preview" : "Loading Preview…"
      }</text>
    </Show>
  }>
    <BlockDisclosureProvider value={disclosure}>
      <ScrollPreserveProvider value={plainScroll}>
        <scrollbox
          ref={setScrollbox}
          maxHeight={props.height}
          viewportOptions={{ paddingRight: 1 }}
          verticalScrollbarOptions={{ paddingLeft: 1, trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}
        >
          <TranscriptRows blocks={props.preview.blocks} sessionId={props.preview.sessionId} streamingToolText={props.preview.streamingToolText}
            showThinking={props.showThinking} diffColors={props.diffColors} settled={true}
            frameRow={(block, children) => {
              const key = nextKey++
              return <box flexDirection="column" ref={el => {
                rows.set(key, { el, block })
                const unregister = registry.register(el, () => key)
                onCleanup(() => { unregister(); rows.delete(key) })
              }}>{children}</box>
            }}
          />
        </scrollbox>
      </ScrollPreserveProvider>
    </BlockDisclosureProvider>
  </Show>
}
