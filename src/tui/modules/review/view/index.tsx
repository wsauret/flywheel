/** @jsxImportSource @opentui/solid */
import { createMemo, For, Show } from "solid-js"
import { OpaqueBox } from "../../../components/layout/opaque-box.js"
import { Button } from "../../../components/controls/button.js"
import { useHoverHighlight } from "../../../components/controls/use-hover-highlight.js"
import { useTheme } from "../../../context/theme.js"
import { BOLD } from "../../../terminal/text-attributes.js"
import { displayWidth, truncateToWidth } from "../../../terminal/text.js"
import { plural } from "../comment.js"
import { lineCountWords } from "../../../../protocol/git/diff/line-counts.js"
import { OTHER_WORK_TITLE } from "../../../../protocol/modules/review/index.js"
import { DiffPane } from "./diff-pane.js"
import { ListPane } from "./list-pane.js"
import type { Hint, ReviewModel } from "../model.js"
import { Sheets } from "./sheets.js"
import { ReadingView, readingFailure } from "../../../components/modal/reading-view.js"
import { newestAttempt, readingWords } from "../../../../protocol/runtime/reading.js"

const HINT_GAP = 3

/** The changes of a session, one row about them above, and one row with the keys below. */
export function ReviewView(props: { readonly model: ReviewModel }) {
  const geometry = () => props.model.geometry()
  const height = () => geometry().height + 2
  const listOver = () => !geometry().beside && props.model.list.focused()
  return <OpaqueBox position="relative" flexDirection="column" width="100%" height={height()}>
    <Header model={props.model} />
    <box flexDirection="row" height={geometry().height} flexShrink={0}>
      <Show when={geometry().beside}>
        <ListPane model={props.model} />
        <box width={1} flexShrink={0} />
      </Show>
      {/* The diff stays mounted under the list, so an open comment keeps its text and the place holds. */}
      <box visible={!listOver()}>
        <ReadingView of={props.model.reading()} what="changes" retry={{ hotkey: "r", run: props.model.scope.refresh }}>
          {() => <DiffPane model={props.model} />}
        </ReadingView>
      </box>
      <Show when={listOver()}><ListPane model={props.model} /></Show>
    </box>
    <Footer model={props.model} />
    <Sheets model={props.model} />
  </OpaqueBox>
}

const width = (model: ReviewModel) => { const { beside, listWidth, diffWidth } = model.geometry(); return beside ? listWidth + 1 + diffWidth : diffWidth }

function Header(props: { readonly model: ReviewModel }) {
  const { theme } = useTheme()
  const own = createMemo(() => props.model.opened().files.filter(file => !file.other))
  const totals = createMemo(() => own().reduce((sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }), { additions: 0, deletions: 0 }))
  const files = () => own().length
  const drafts = () => props.model.drafts().length
  const onlyOthers = () => !files() && !props.model.opened().folders.length && props.model.opened().files.length > 0
  const viewed = () => files() > 0 ? `${props.model.viewedCount()}/${files()} viewed` : ""
  const draftWords = () => drafts() > 0 ? plural(drafts(), "draft") : ""
  const sums = () => {
    if (onlyOthers()) return [`${OTHER_WORK_TITLE}: ${plural(props.model.opened().files.length, "file")}`, "", ""]
    const { added, removed } = lineCountWords(totals().additions, totals().deletions)
    return [plural(files(), "file"), added, removed]
  }
  const compact = () => width(props.model) < 80
  const roomy = () => width(props.model) - 69 - viewed().length - draftWords().length - 4 > sums().join(" ").length + 3
  const locked = () => !!(props.model.target() || props.model.sheet() || props.model.busy())
  return <box flexDirection="row" height={1} flexShrink={0} width={width(props.model)} justifyContent="space-between" gap={HINT_GAP} paddingRight={1} backgroundColor={theme.backgroundRaised} selectable={false}>
    <box flexDirection="row" flexShrink={0}>
      <text selectable={false} fg={theme.primary} attributes={BOLD}>{" Review "}</text>
      <box flexDirection="row" gap={1}>
        <Button label={compact() ? "All" : "All changes"} hotkey="1" muted={props.model.opened().scope !== "all"} disabled={locked()} onPress={props.model.scope.all} />
        <Button label={compact() ? "Since" : "Since last review"} hotkey="2" muted={props.model.opened().scope !== "since"} disabled={locked() || !props.model.hasReview()} onPress={props.model.scope.since} />
        <Button label={compact() ? "Finish" : "Finish review"} hotkey="F" disabled={locked() || !!newestAttempt(props.model.reading()) || !props.model.canFinish()} onPress={props.model.scope.finish} />
      </box>
    </box>
    <Show when={readingWords(props.model.reading())} fallback={<box flexDirection="row" gap={2} flexShrink={0}>
      <Show when={roomy()}><text selectable={false} wrapMode="none" fg={theme.textMuted}>{`${sums()[0]} `}<span style={{ fg: theme.diffAdded }}>{sums()[1]}</span>{" "}<span style={{ fg: theme.diffRemoved }}>{sums()[2]}</span></text></Show>
      <Show when={viewed() && width(props.model) >= (drafts() ? 90 : 70)}><text selectable={false} wrapMode="none" fg={theme.textMuted}>{viewed()}</text></Show>
      <Show when={draftWords()}><box onMouseDown={() => { props.model.openSend() }}><text selectable={false} wrapMode="none" fg={theme.primary}>{draftWords()}</text></box></Show>
    </box>}>
      {(source) => <text selectable={false} wrapMode="none" fg={theme.textMuted}>{source()}</text>}
    </Show>
  </box>
}

const hintWidth = ({ key, label }: Hint) => displayWidth(key) + 1 + displayWidth(label) + HINT_GAP

/** The keys that work now. The row shows as many as it holds, and the key list names them all. */
function Footer(props: { readonly model: ReviewModel }) {
  const { theme } = useTheme()
  const end = createMemo((): readonly Hint[] => {
    if (props.model.target() || props.model.sheet()) return []
    const drafts = props.model.drafts().length
    return [
      ...(drafts > 0 ? [{ key: "s", label: `send ${drafts}`, run: props.model.openSend }] : []),
      { key: "r", label: "Refresh", run: props.model.scope.refresh },
      { key: "?", label: props.model.opened().warnings.length ? "warnings" : "keys", run: props.model.showKeys },
      { key: "q", label: "close", run: props.model.close },
    ]
  })
  const room = () => width(props.model) - 2 - end().reduce((sum, hint) => sum + hintWidth(hint), 0)
  const start = createMemo((): readonly Hint[] => {
    if (props.model.sheet()) return []
    let used = 0
    return props.model.hints().filter((hint) => (used += hintWidth(hint)) <= room())
  })
  return <box flexDirection="row" height={1} flexShrink={0} width={width(props.model)} justifyContent="space-between" gap={HINT_GAP} paddingLeft={1} paddingRight={1} backgroundColor={theme.backgroundRaised} selectable={false}>
    <Show when={props.model.notice() ?? readingFailure({ of: props.model.reading(), what: "changes", retryHotkey: "r" }, room())} fallback={<box flexDirection="row" gap={HINT_GAP}><For each={start()}>{(hint) => <FooterHint hint={hint} />}</For></box>}>
      {(notice) => <text selectable={false} wrapMode="none" fg={theme.text}>{truncateToWidth(notice(), room())}</text>}
    </Show>
    <box flexDirection="row" gap={HINT_GAP} flexShrink={0}><For each={end()}>{(hint) => <FooterHint hint={hint} />}</For></box>
  </box>
}

function FooterHint(props: { readonly hint: Hint }) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  return <box flexShrink={0} backgroundColor={hover.background()} {...hover.handlers} onMouseDown={() => { props.hint.run() }}>
    <text selectable={false} wrapMode="none" fg={theme.textMuted}><span style={{ fg: theme.text, attributes: BOLD }}>{props.hint.key}</span>{` ${props.hint.label}`}</text>
  </box>
}
