import { createMemo, Index, Show } from "solid-js"
import { subagentTitle } from "../../../../src/protocol/client/work/background-index.js"
import { CATCH_UP_COPY, catchUpGroups, catchUpMore, catchUpSince, type CatchUpStage } from "../../../../src/protocol/modules/catch-up/client.js"
import type { CatchUpSource, CatchUpView } from "../../../../src/protocol/modules/catch-up/index.js"
import { useClient, useClientExtensions } from "../../app/client-context.js"
import { Icon, ICONS } from "../../app/controls/icons.js"
import "./box.css"

/** The catch-up of `sessionId`, which scrolls with its conversation (PI-INTERACTION-335). */
export function CatchUpBox(props: {
  readonly sessionId: string
  readonly view: CatchUpView
  readonly stage: CatchUpStage
  /** The person asks for the lines under the headline. */
  readonly onDetails: () => void
  readonly onDismiss: () => void
}) {
  const client = useClient()
  const extensions = useClientExtensions()
  // A box that stays past midnight says "yesterday" with the next frame.
  const since = createMemo(() => { client.state(); return catchUpSince(props.view.since, Date.now()) })
  const more = createMemo(() => props.view.content && catchUpMore(props.view.content))
  const groups = createMemo(() => props.stage === "whole" && props.view.content ? catchUpGroups(props.view.content) : [])

  const open = (source: CatchUpSource): void => {
    switch (source.kind) {
      case "message": void client.actions.openAround(props.sessionId, source.entryId).then((blockId) => client.markBlock(blockId)); return
      // This session is the place that Back returns to.
      case "session": client.openLinked(source.sessionId, { label: subagentTitle(client.state().backgroundIndex, source.sessionId), parentSessionId: props.sessionId }); return
      case "workflow": extensions.some((extension) => extension.openTarget?.(source))
    }
  }

  return <section class="catch-up" aria-label={CATCH_UP_COPY.label} data-stage={props.stage}>
    <div class="catch-up-top">
      <span class="catch-up-since">{since()}{props.stage === "writing" ? ` · ${CATCH_UP_COPY.writing}` : ""}</span>
      <button type="button" class="catch-up-close" aria-label={CATCH_UP_COPY.dismiss} title={CATCH_UP_COPY.dismiss} onClick={() => props.onDismiss()}><Icon path={ICONS.close} size={14} /></button>
    </div>
    <div class="catch-up-body">
      <p class="catch-up-headline">{props.view.content?.headline}</p>
      <Show when={props.stage === "headline" && more()}>{(label) =>
        <button type="button" class="catch-up-more" data-grows-row onClick={() => props.onDetails()}>{label()}</button>
      }</Show>
      <Index each={groups()}>{(group) => <div class="catch-up-group">
        <h3>{group().label}</h3>
        <Index each={group().lines}>{(line) => {
          const letters = createMemo(() => [...line().text])
          return <button type="button" class="catch-up-line" onClick={() => open(line().source)}>
            {letters().slice(0, -1).join("")}<span class="catch-up-end">{letters().at(-1)}<Icon path={ICONS.chevronRight} size={12} /></span>
          </button>
        }}</Index>
      </div>}</Index>
    </div>
  </section>
}
