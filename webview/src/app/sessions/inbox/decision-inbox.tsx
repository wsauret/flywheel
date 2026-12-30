import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { scopedQuestionImageReads, type QuestionImageReads } from "../../../../../src/protocol/client/chat/questions/question-images.js"
import { inboxRows, type AccountListedChat } from "../../../../../src/protocol/client/session/session-list-groups.js"
import { watchDecision, type DecisionState } from "../../../../../src/protocol/client/chat/questions/decision-inbox.js"
import { stopWords } from "../../../../../src/protocol/client/session/row-marks.js"
import type { QuestionSkip } from "../../../../../src/protocol/client/chat/questions/question-settlement.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import type { AccountSessions } from "../../../client/session/account/account-sessions.js"
import { useClient } from "../../client-context.js"
import { createQuestionInteractions, QuestionPanel } from "../../transcript/questions/question-panel.js"
import { Sheet, SheetRow } from "../../sheets/sheet.js"
import { ProjectChip } from "../project-chip.js"
import { projectActions, useSessionActions } from "../session-actions.js"

type Entry = ReturnType<typeof inboxRows>[number]

interface Selection {
  readonly entry: Entry
  readonly interactions: ReturnType<typeof createQuestionInteractions>
}

/** A sheet above the session list. Only Answer here acquires a question client. */
export function DecisionInbox(props: { account: AccountSessions; entries: readonly AccountListedChat[]; dismiss: () => void }) {
  const client = useClient()
  const actions = useSessionActions()
  if (props.account.host.onRevoked) onCleanup(props.account.host.onRevoked(props.dismiss))
  const [selected, select] = createSignal<Selection>()
  const back = () => select(undefined)
  const entries = createMemo(() => inboxRows(props.entries))
  const open = ({ project, chat }: Entry) => {
    props.dismiss()
    projectActions(client, actions, project.id).onSelect(chat.id)
  }
  function Group(group: { decisions: boolean }) {
    const rows = createMemo(() => entries().filter(entry => entry.place.asks === group.decisions))
    return <>
      <div class="sheet-section">{group.decisions ? "Decisions" : "Unread stops"}</div>
      <Key each={rows()} by={entry => entry.place.key} fallback={
        <div class="sheet-empty">{!props.account.ready() ? "Checking…" : group.decisions ? "No pending questions" : "No unread stops"}</div>
      }>{entry => {
        // A row belongs to one machine, project and chat. A replacement
        // question starts with its own choices, even if it reuses a tool id.
        let draft: Selection | undefined
        const answer = () => {
          const current = entry()
          if (draft?.entry.place.since !== current.place.since) draft = { entry: current, interactions: createQuestionInteractions() }
          select(draft)
        }
        const preview = () => {
          const { question, stopped } = entry().chat
          return question ? question.line : stopped && stopWords(stopped)
        }
        const target = () => `${entry().chat.title} (${entry().project.label})`
        return <div class="decision-row">
          <SheetRow label={entry().chat.title} detail={<>
            <ProjectChip label={entry().project.label} slot={entry().project.colorSlot} />
            <Show when={preview()}>{line => <> · {line()}</>}</Show>
          </>} />
          <div class="sheet-row-actions">
            <Show when={group.decisions}>
              <button class="primary" aria-label={`Answer here: ${target()}`} onClick={answer}>Answer here</button>
            </Show>
            <button class="ghost-text" aria-label={`Open session: ${target()}`} onClick={() => open(entry())}>Open session</button>
          </div>
        </div>
      }}</Key>
    </>
  }
  return <>
    <Sheet title="Needs you" fill onClose={props.dismiss} onBack={props.dismiss}>
      <Group decisions={true} />
      <Group decisions={false} />
    </Sheet>
    <Show when={selected()} keyed>{selection =>
      <DecisionForm selection={selection} listed={entries().find(item => item.place.key === selection.entry.place.key)} back={back} />
    }</Show>
  </>
}

function DecisionForm(props: { selection: Selection; listed: Entry | undefined; back: () => void }) {
  const client = useClient()
  const { entry: { project, chat, place }, interactions } = props.selection
  const [state, publish] = createSignal<DecisionState>({ status: "checking" })
  const listed = () => props.listed ?? props.selection.entry
  const current = () => props.listed?.chat.question?.openedAt === place.since
  const ready = () => current() && state().status === "ready"
  const lifetime = new AbortController()
  let images: QuestionImageReads
  let watch: ReturnType<typeof watchDecision> | undefined
  function close() {
    if (lifetime.signal.aborted) return
    watch?.close()
    lifetime.abort()
  }
  onCleanup(close)
  createEffect(() => {
    if (current()) return
    // An accepted mutation can remove the feed entry before its reply arrives.
    const status = state().status
    if (status === "sending" || status === "sent" || status === "uncertain" || status === "stale") return
    close()
    publish(previous => ({ ...previous, status: "stale" }))
  })
  async function attach() {
    try {
      const host = client.account!.host
      const connection = project.id === host.projectId ? client.connection : await host.attachDecision!(project.id, lifetime.signal, client.host.clientIdentity)
      if (lifetime.signal.aborted) return
      images = scopedQuestionImageReads(connection, lifetime.signal)
      watch = watchDecision(connection, chat.id, place.since, publish)
    } catch (cause) {
      if (!lifetime.signal.aborted) publish({ status: "failed", error: describeFailure(cause) })
    }
  }
  void attach()
  function settle(input: QuestionSkip) {
    return ready() && watch ? watch.settle(input) : Promise.resolve(false)
  }
  const message = () => {
    const { status, error } = state()
    switch (status) {
      case "checking": return "Checking the question…"
      case "ready": return undefined
      case "sending": return "Sending…"
      case "sent": return "Response sent."
      case "stale": return "This question is no longer pending. Go back to Needs you."
      case "failed": return `${error ?? "Could not check this question."} Go back and open it again.`
      case "uncertain": return "Could not confirm delivery. Go back and reopen the question to check."
    }
  }
  return <Sheet title="Decision" fill onBack={props.back} onClose={props.back}>
    <SheetRow label={listed().chat.title} detail={<ProjectChip label={listed().project.label} slot={listed().project.colorSlot} />} />
    <div class="decision-message" role="status">{message()}</div>
    <Show when={state().question}>{question =>
      <div inert={!ready()} aria-busy={state().status === "checking" || state().status === "sending" || undefined}>
        <QuestionPanel block={question} sessionId={() => chat.id} interactions={interactions} current={ready} decision={{
          images, back: props.back, settle,
        }} />
      </div>
    }</Show>
  </Sheet>
}
