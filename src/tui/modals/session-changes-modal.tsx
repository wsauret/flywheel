/** @jsxImportSource @opentui/solid */
import { createMemo, onCleanup, Show, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import type { MutationDiff } from "../../infra/substrate/file-mutations/mutation-diff.js"
import type { DiffColorMode } from "../../orchestration/config/schema/schema.js"
import type { SessionChangeFile } from "../../protocol/session/session-changes-protocol-types.js"
import type { SessionChangesModalControls, SessionChangesView } from "./session-changes-modal-types.js"
import { useModalDimensions } from "../components/modal/use-modal-dimensions.js"
import { useTheme } from "../context/theme.js"
import { Button } from "../components/controls/button.js"
import { ModalFrame } from "../components/modal/modal-frame.js"
import { ModalFooter } from "../components/modal/modal-footer.js"
import { DiffPreview, parseDiffs } from "../transcript/output-blocks/tools/diff-preview.js"
import { BOLD } from "../terminal/text-attributes.js"
import { sessionChangeFileView, sessionChangeFolderLabel, sessionChangePathParts, sessionChangesLabel, type SessionChangesRow } from "../../protocol/client/session/changes/session-changes-copy.js"
import { KERNEL_COMMAND_NAMES } from "../../protocol/commands/command-names.js"

const CHANGES_CONTROLS = ["Up/Down file · Enter expand · v Viewed · u Undo · PgUp/PgDn scroll · Esc close"]
const DIFF_ACTION = { added: "add", modified: "update", removed: "delete" } as const

function NetDiff(props: { diff: MutationDiff; complete: boolean; expanded: boolean; onToggle: () => void; diffColors: Accessor<DiffColorMode> }) {
  const parsed = createMemo(() => {
    const diff = parseDiffs(props.diff.files.map(file => ({
      path: file.path, unifiedDiff: file.unifiedDiff, action: DIFF_ACTION[file.change], hideHeading: true,
      ...(file.omittedLines !== undefined ? { omittedLines: file.omittedLines } : {}),
    })), props.expanded)
    return { ...diff, files: diff.files.map(file => ({ ...file, moreBytes: !props.complete })) }
  })
  return <DiffPreview parsed={parsed()} omissions={props.diff.omissions} onToggleFile={props.onToggle} diffColors={props.diffColors} />
}

export function SessionChangesModal(props: {
  view: SessionChangesView | undefined
  controls: SessionChangesModalControls
  diffColors: Accessor<DiffColorMode>
}) {
  const { theme } = useTheme()
  const { modalWidth, listMaxHeight } = useModalDimensions(150, { reservedRows: 11, maxHeight: 40, footerRows: () => CHANGES_CONTROLS })
  const state = () => props.view?.snapshot()
  const controls = () => props.controls
  const list = () => state()?.list
  const listData = () => { const current = list(); return current && "data" in current ? current.data : undefined }
  const listError = () => { const current = list(); return current?.status === "error" ? current.error : undefined }
  // The list never loads while the summary read has failed, so that failure is the line to show.
  const summaryError = () => { const current = state()?.summary; return current?.status === "error" ? current.error : undefined }
  const gaps = () => listData()?.unknownFileMutationGaps ?? 0
  const badgeColor = (change: SessionChangeFile["change"]) => change === "added" ? theme.diffAdded : change === "removed" ? theme.diffRemoved : theme.warning

  // Paths read relative to the directory that the list states, the chat's current one (ARCH-DIRECTORIES-009).
  const FolderSection = (row: Accessor<Extract<SessionChangesRow, { kind: "folder" }>>, index: Accessor<number>, executionCwd: Accessor<string>) => {
    const selected = () => controls().cursor() === index()
    return <box ref={element => onCleanup(controls().registerSection(row().key, element))} flexDirection="column" marginTop={index() > 0 ? 1 : 0}>
      <box ref={element => onCleanup(controls().registerHeader(row().key, element))} flexDirection="row" alignItems="center" gap={1} width="100%" paddingLeft={1} paddingRight={1}
        backgroundColor={theme.backgroundRaised} onMouseDown={() => { controls().setCursor(index()); controls().toggleExpanded(row().key) }}>
        <text fg={selected() ? theme.primary : theme.text} attributes={BOLD} flexShrink={1} wrapMode="none" truncate>{`${selected() ? "> " : "  "}${sessionChangeFolderLabel(row(), executionCwd())}`}</text>
        <text fg={theme.diffRemoved} flexShrink={0}>removed</text>
        <text fg={theme.textMuted} flexShrink={0}>{controls().isExpanded(row().key) ? "▾" : "▸"}</text>
      </box>
    </box>
  }

  const FileSection = (view: Accessor<SessionChangesView>, file: Accessor<SessionChangeFile>, index: Accessor<number>, executionCwd: Accessor<string>) => {
    const fileId = () => file().fileId
    const review = createMemo(() => sessionChangeFileView(view().controller, view().snapshot(), file(), executionCwd()))
    const currentFile = () => review().file
    const label = () => review().label
    const pathParts = createMemo(() => sessionChangePathParts(label()))
    const selected = () => controls().cursor() === index()
    const undo = () => review().undo
    const undoTone = () => {
      const current = undo()
      return current?.status === "submitting" ? theme.textMuted : current?.status === "result" && current.result.status === "completed" ? theme.success : theme.warning
    }
    const viewed = () => currentFile().review.status === "viewed"
    return <box ref={element => onCleanup(controls().registerSection(fileId(), element))} flexDirection="column" marginTop={index() > 0 ? 1 : 0} paddingLeft={currentFile().folder ? 2 : 0}>
      <box ref={element => onCleanup(controls().registerHeader(fileId(), element))} flexDirection="row" alignItems="center" gap={1} width="100%" paddingLeft={1} paddingRight={1}
        backgroundColor={theme.backgroundRaised} onMouseDown={() => controls().setCursor(index())}>
        {/* Only the path and the writers give up width, so a long path never breaks the status or the buttons.
            The directory gives it up first, so the file name stays whole, as on the web. */}
        <box flexDirection="row" flexShrink={1} minWidth={0} overflow="hidden">
          <text fg={selected() ? theme.primary : theme.text} attributes={BOLD} flexShrink={1} wrapMode="none" truncate>{`${selected() ? "> " : "  "}${pathParts().directory}`}</text>
          <text fg={selected() ? theme.primary : theme.text} attributes={BOLD} flexShrink={0} wrapMode="none">{pathParts().name}</text>
        </box>
        <text fg={badgeColor(currentFile().change)} flexShrink={0}>{currentFile().change}</text>
        <Show when={review().writers}>{writers => <text fg={theme.agentName} flexShrink={1} wrapMode="none" overflow="hidden">{writers()}</text>}</Show>
        <box flexGrow={1} />
        <box flexDirection="row" gap={1} flexShrink={0}>
          <Button label={currentFile().review.status === "unknown" ? "[-] Review unknown" : `${viewed() ? "[x]" : "[ ]"} Viewed`} hotkey="v" disabled={!review().canSetViewed} onPress={() => controls().toggleViewed(currentFile())} />
          <Button label="Undo" hotkey="u" disabled={!review().canUndo} onPress={() => controls().requestUndo(fileId())} />
          <Show when={!review().canUndo && review().undoUnavailableReason}>{reason => <text fg={theme.textMuted}>{reason()}</text>}</Show>
        </box>
      </box>
      <Show when={review().viewedMessage}>{message => <text fg={theme.warning}>{`  ${message()}`}</text>}</Show>
      <Show when={undo()}>{current => <box flexDirection="column" paddingLeft={2}>
        <Show when={current().status === "confirming"}>
          <text fg={theme.warning} attributes={BOLD}>{`Undo all changes to ${label()}?`}</text>
          <box flexDirection="row" gap={1}>
            <Button label="Confirm" hotkey="y" disabled={!review().canConfirmUndo} onPress={() => controls().confirmUndo()} />
            <Button label="Cancel" hotkey="Esc" muted onPress={() => controls().cancelUndo()} />
          </box>
          <Show when={!review().canConfirmUndo}><text fg={theme.textMuted}>{review().undoUnavailableReason}</text></Show>
        </Show>
        <Show when={review().undoLine}>{line => <text fg={undoTone()}>{line()}</text>}</Show>
      </box>}</Show>
      <Show when={!viewed()}>
      <Show when={review().diff} fallback={<text fg={theme.textMuted}>{`  ${review().statusLine}`}</text>}>
        {ready => <NetDiff diff={ready().diff} complete={ready().complete} expanded={controls().isExpanded(fileId())} onToggle={() => controls().toggleExpanded(fileId())} diffColors={props.diffColors} />}
      </Show>
      </Show>
    </box>
  }

  return <ModalFrame title={KERNEL_COMMAND_NAMES.changes} width={modalWidth()} onClose={() => controls().close()}>
    <text fg={theme.textMuted}>{`Session: ${props.view?.controller.sessionId ?? "none"} | ${sessionChangesLabel(state()?.summary)}`}</text>
    <Show when={gaps() > 0}><text fg={theme.warning}>{`${gaps()} change${gaps() === 1 ? "" : "s"} could not be read; the list may be incomplete and Undo is unavailable`}</text></Show>
    <Show when={summaryError() ?? listError()}>{error => <text fg={theme.error}>{`Could not read changes: ${error()}`}</text>}</Show>
    <scrollbox ref={target => controls().attachScroll(target)} height={listMaxHeight()} width="100%">
      <Show when={list()?.status === "loading" && !listData() && summaryError() === undefined}><text fg={theme.textMuted}>Loading...</text></Show>
      <Show when={listData()?.files.length === 0}><text fg={theme.textMuted}>No files changed in this session.</text></Show>
      <Show when={props.view}>{view => <Show when={listData()}>{data => <Key each={controls().rows()} by={row => row.key}>{(row, index) => {
        const current = row()
        const executionCwd = () => data().executionCwd
        // A row's key fixes its kind, so each accessor keeps the latest row of the kind it mounted.
        return current.kind === "folder" ? FolderSection(() => { const latest = row(); return latest.kind === "folder" ? latest : current }, index, executionCwd) : FileSection(view, () => { const latest = row(); return latest.kind === "file" ? latest.file : current.file }, index, executionCwd)
      }}</Key>}</Show>}</Show>
    </scrollbox>
    <ModalFooter rows={CHANGES_CONTROLS} align="left" />
  </ModalFrame>
}
