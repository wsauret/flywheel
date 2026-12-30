/** @jsxImportSource @opentui/solid */

import { createEffect, createMemo, createRoot, createSignal, on, onCleanup, Show } from "solid-js"
import { scopedQuestionImageReads } from "../../../protocol/client/chat/questions/question-images.js"
import { inboxRows } from "../../../protocol/client/session/session-list-groups.js"
import { watchDecision, type DecisionState } from "../../../protocol/client/chat/questions/decision-inbox.js"
import { createDraftCache, type DraftCache } from "../../components/composer/create-draft-cache.js"
import { Button } from "../../components/controls/button.js"
import { openImageViewer } from "../../components/modal/image-viewer.js"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET } from "../../components/modal/modal-frame.js"
import { createKeyedListSelection } from "../../components/modal/select/create-keyed-list-selection.js"
import { createListModalKeys } from "../../components/modal/select/modal-list-keys.js"
import { ModalSelect } from "../../components/modal/select/modal-select.js"
import type { FlatRow } from "../../components/modal/select/modal-select-types.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import { AttachmentImagesProvider, QuestionImagesProvider } from "../../context/attachment-images.js"
import { useTheme } from "../../context/theme.js"
import type { DecisionInboxDeps } from "../../hooks/overlays/modals/session/use-session-modal-types.js"
import { QuestionDock } from "./question-dock.js"
import { createQuestionInputRegistry, QuestionInputProvider } from "./question-input.js"
import { truncateToWidth } from "../../terminal/text.js"
import { chatName, projectNameToWidth } from "../../modals/session-picker/picker-helpers.js"

type Entry = ReturnType<typeof inboxRows>[number] & { readonly name: string }
const FRAME_WIDTH = 80

/** The list owns the project connections. The inbox owns a separate selection and never previews a chat. */
export function openDecisionInbox(deps: DecisionInboxDeps): void {
  const { modal } = deps
  const drafts = new Map<string, DraftCache>()
  const model = createRoot((dispose) => {
    const rows = createMemo(() => {
      const list = deps.list()
      const entries = inboxRows(list.needsYou)
      const names = new Map(list.projects.map(({ project, path }) => [project.id, path ?? project.label]))
      const result: FlatRow<Entry>[] = []
      for (const asks of [true, false]) {
        const group = entries.filter(({ place }) => place.asks === asks)
        const name = asks ? "Decisions" : "Unread stops"
        result.push({ kind: "category", id: name, rowIndex: result.length, categoryLabel: group.length ? `${name} (${group.length})` : `No ${name.toLowerCase()}` })
        for (const entry of group) {
          const { place, chat, project } = entry
          const id = JSON.stringify([place.key, place.since, place.asks ? null : chat.stopped?.stopKey])
          const value = { ...entry, name: names.get(project.id) ?? project.label }
          result.push({ kind: "option", id, rowIndex: result.length, option: { id, value, title: chatName(chat).replace(/\s+/g, " ") } })
        }
      }
      return result
    })
    const selection = createKeyedListSelection(() => rows().map(row => row.kind === "option" ? row.id : undefined))
    return { rows, selection, dispose }
  })
  const { rows, selection, dispose } = model
  const selected = () => {
    const row = rows()[selection.cursor()]
    return row?.kind === "option" ? row.option : undefined
  }
  const back = () => { inbox.close() }
  function openChat(entry: Entry): void {
    back()
    deps.openChat(entry)
  }
  function activate(open = false): void {
    const option = selected()
    if (!option || !selection.claim()) return
    const { id, value: entry } = option
    if (open || !entry.place.asks) return openChat(entry)
    if (entry.project.state.kind === "held") return
    const cache = drafts.get(id) ?? createDraftCache()
    drafts.set(id, cache)
    const current = () => rows().some(row => row.id === id)
    openDecision(deps, entry, current, cache, () => openChat(entry))
  }
  const onKey = createListModalKeys({ rows, cursor: selection.cursor, setCursor: selection.select, onSelect: () => activate(), onClose: back,
    extra(event) {
      if (event.name !== "o" || event.ctrl || event.meta) return false
      event.preventDefault?.()
      activate(true)
      return true
    },
  })
  const inbox = modal.push(() => {
    const { theme } = useTheme()
    const footer = ["↑↓ choose · esc back"]
    const { modalWidth, listMaxHeight } = useModalDimensions(FRAME_WIDTH, { footerRows: () => footer, reservedRows: 11 })
    const result = createMemo(() => ({ capped: false, totalMatches: rows().length - 2, rows: rows().map(row => {
      if (row.kind === "category") return row
      const project = projectNameToWidth(row.option.value.name, Math.floor(modalWidth() / 3))
      return { ...row, option: { ...row.option, footer: project } }
    }) }))
    return <ModalFrame title="Needs you" width={modalWidth()} back={{ label: "Back", onPress: back }} onClose={back} gap={1}>
      <ModalSelect result={result()} cursor={selection.cursor()} navigationRevision={selection.revision()} theme={theme} listMaxHeight={listMaxHeight()} onRowClick={selection.select} footerRows={footer} />
      <box flexDirection="row" flexWrap="wrap" gap={1}>
        <Show when={selected()?.value.place.asks}><Button label="Answer here" disabled={selected()?.value.project.state.kind === "held"} hotkey="enter" onPress={() => activate()} /></Show>
        <Show when={selected()}><Button label="Open session" hotkey={selected()?.value.place.asks ? "o" : "enter"} onPress={() => activate(true)} /></Show>
      </box>
    </ModalFrame>
  }, { onKey, onClose() { dispose(); deps.closed() } })
}

function openDecision(deps: DecisionInboxDeps, { project, chat, place, name }: Entry, current: () => boolean, cache: DraftCache, openChat: () => void): void {
  const { modal } = deps
  const client = deps.client(project.id)
  const input = createQuestionInputRegistry()
  const [state, publish] = createSignal<DecisionState>({ status: "checking" })
  const watch = watchDecision(client, chat.id, place.since, publish)
  const lifetime = new AbortController()
  const images = scopedQuestionImageReads(client, lifetime.signal)
  const close = () => {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    watch.close()
  }
  const ready = () => state().status === "ready"
  const back = () => { form.close() }
  const skip = () => { if (ready()) input.input({ name: "escape" }) }
  const form = modal.push(() => {
    onCleanup(close)
    const { theme } = useTheme()
    const { modalWidth, termHeight } = useModalDimensions(FRAME_WIDTH)
    const width = () => modalWidth() - MODAL_FRAME_HORIZONTAL_INSET
    // A feed removal can overtake the last snapshot before a write. Cancel that
    // read, but let a write that already left the terminal report its outcome.
    createEffect(on(current, (present) => {
      if (present) return
      const { status } = state()
      if (status === "sent" || status === "sending" || status === "uncertain") return
      close()
      publish({ ...state(), status: "stale" })
    }))
    const message = () => {
      switch (state().status) {
        case "stale": return "This question is no longer pending. Go back to Needs you."
        case "failed": return `${state().error ?? "Cannot reach the question."} Go back and reopen it.`
        case "uncertain": return "Delivery is uncertain. Go back and reopen to check."
        default: return undefined
      }
    }
    const busy = () => state().status === "checking" ? "Checking question..." : state().status === "sending" ? "Sending..." : undefined
    return <ModalFrame title="Decision" back={{ label: "Back", onPress: back }} onClose={back} busy={busy()} width={modalWidth()} height={Math.max(1, termHeight() - 2)}>
      <text flexShrink={0} fg={theme.primary} wrapMode="none">{projectNameToWidth(name, width())}</text>
      <text flexShrink={0} fg={theme.text} wrapMode="none">{truncateToWidth(chatName(chat).replace(/\s+/g, " "), width(), "…")}</text>
      <Show when={message()}>{(words) => <text flexShrink={0} maxHeight={3} fg={theme.warning}>{words()}</text>}</Show>
      <box flexGrow={1} flexShrink={1} minHeight={1} justifyContent="flex-start">
        <Show when={state().question}>{(question) =>
          <AttachmentImagesProvider value={{ visible: form.isTop, open: (image, label) => { if (form.isTop()) openImageViewer(modal, image, label) } }}>
          <QuestionImagesProvider value={images}><QuestionInputProvider registry={input}>
            <QuestionDock sessionId={chat.id} question={question()} draftCache={cache} width={width()} captureFocus={() => form.isTop() && ready()} escapeHint="back"
              needsYouCount={0} onOpenSessions={back}
              onAnswer={answers => ready() && current() ? watch.settle({ kind: "answer", answers }) : Promise.resolve(false)}
              onCancel={() => ready() && current() ? watch.settle({ kind: "cancel" }) : Promise.resolve(false)} />
          </QuestionInputProvider></QuestionImagesProvider>
          </AttachmentImagesProvider>
        }</Show>
      </box>
      <box flexDirection="row" flexShrink={0} flexWrap="wrap" gap={1}>
        <Show when={ready()}><Button label="Skip" hotkey="ctrl+g" onPress={skip} /></Show>
        <Button label="Open session" hotkey="ctrl+o" onPress={() => { back(); openChat() }} />
      </box>
    </ModalFrame>
  }, {
    onClose: close,
    onPaste: text => { if (ready()) input.paste(text) },
    onKey(event) {
      event.preventDefault?.()
      if (event.name === "escape") back()
      else if (event.ctrl && event.name === "g") skip()
      else if (event.ctrl && event.name === "o") { back(); openChat() }
      else if (ready()) input.input(event)
    },
  })
}
