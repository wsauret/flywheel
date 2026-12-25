import { createEffect, createMemo, createResource, createSignal, createUniqueId, For, Index, on, onMount, Show } from "solid-js"

import { readRetainedQuery, type QueryReading } from "../../../../../../src/protocol/client/modules/retained-query.js"
import { PROMPT_SECTIONS_ALL_ON, PROMPT_SECTIONS_APPLY, PROMPT_SECTIONS_NO_CHAT, promptSectionHead, promptSectionOffHeading, promptSectionReaderHeading, promptSectionState } from "../../../../../../src/protocol/settings/prompt-section-copy.js"
import { PROMPT_SECTION_SWITCHES, promptSectionsOff, type PromptSectionChange, type PromptSectionPreview, type PromptSectionSwitch } from "../../../../../../src/protocol/settings/prompt-sections.js"
import { settingCatalogRow } from "../../../../../../src/protocol/settings/setting-catalog.js"
import { describeFailure } from "../../../../client/format/failure-message.js"
import { settingKeys, type InlineSettingAction } from "../../../../client/settings-actions.js"
import { useClient, type ClientContextValue } from "../../../client-context.js"
import { scrollEdges } from "../../../controls/scroll-edges.js"
import { SheetSwitch } from "../../controls.js"
import { Sheet, SheetLoading } from "../../sheet.js"
import "../../../../styles/built-in-instructions.css"

const ROW = settingCatalogRow("disabled-prompt-sections")

const edit = (change: PromptSectionChange): InlineSettingAction => ({ kind: "change-prompt-sections", change })

/** Opens the nine switches of the built-in instructions and the preview window, which shows the exact text of the
 *  highlighted switch (PI-CAP-036). `start` is the switch to highlight first. */
export function openBuiltInInstructions(client: ClientContextValue, start?: PromptSectionSwitch): void {
  client.openLocalSheet(() => {
    const disabled = createMemo(() => client.state().settings?.disabledPromptSections, undefined, {
      equals: (before, after) => before?.join(",") === after?.join(","),
    })
    const allOn = () => promptSectionsOff(disabled() ?? []).length === 0
    return (
      <Sheet title={ROW.label} wide fill onClose={client.closeSheet} footer={<>
        <span class="instructions-note">{PROMPT_SECTIONS_APPLY}</span>
        <button class="secondary" aria-disabled={allOn() || undefined} onClick={() => { void client.actions.applySetting(edit({ kind: "all-on" })) }}>{PROMPT_SECTIONS_ALL_ON}</button>
      </>}>
        <Show when={disabled()} fallback={<SheetLoading />}>
          {(off) => <Instructions disabled={off()} start={start} />}
        </Show>
      </Sheet>
    )
  })
}

/** The switches and their one preview. The stylesheet places the preview: beside the list, where hover, focus, and a
 *  click highlight a row, or in a box under the row that a tap highlights. */
function Instructions(props: {
  /** The account's list of the sections that are off. */
  readonly disabled: readonly string[]
  readonly start: PromptSectionSwitch | undefined
}) {
  const client = useClient()
  const [highlighted, highlight] = createSignal(props.start)
  /** The preview beside the list always shows a text. */
  const shown = createMemo(() => highlighted() ?? PROMPT_SECTION_SWITCHES[0]!.id)
  const place = () => PROMPT_SECTION_SWITCHES.findIndex(({ id }) => id === shown())

  // One read gives all nine texts, so a highlight reads nothing. A saved change reads again, because a switch can change
  // a few words of another section, and the shown text stays until the new one arrives.
  const chat = createMemo(() => client.state().rootSessionId)
  const [reading, { refetch }] = createResource(
    () => ({ chat: chat(), disabled: props.disabled }),
    ({ chat: id }, { value }): Promise<QueryReading<readonly PromptSectionPreview[]>> | undefined =>
      id === undefined ? undefined : readRetainedQuery(id, () => client.connection.query({ type: "promptSections", sessionId: id }), value),
  )
  const current = () => reading.latest?.key === chat() ? reading.latest : undefined
  const preview = createMemo(() => current()?.value?.find(({ id }) => id === shown()))

  const panelId = createUniqueId()
  let panel!: HTMLElement
  let text!: HTMLDivElement
  createEffect(on(shown, () => { text.scrollTop = 0 }, { defer: true }))
  onMount(() => { if (props.start) panel.scrollIntoView({ block: "nearest" }) })
  /** Whether the stylesheet put the preview beside the list. `target` is the row, or its name. */
  const beside = (target: HTMLElement) => panel.getBoundingClientRect().left >= target.getBoundingClientRect().right
  // Under a row, the preview moves the rows below it, so there only a tap opens it.
  const pointAt = (id: PromptSectionSwitch, row: HTMLElement) => { if (beside(row)) highlight(id) }
  const tap = (id: PromptSectionSwitch, name: HTMLElement) => {
    if (beside(name)) { highlight(id); return }
    const { top } = name.getBoundingClientRect()
    highlight((now) => now === id ? undefined : id)
    // The box can leave a place above this row. The row stays under the finger, and its text comes into view.
    const page = name.closest(".sheet-body")
    if (page) page.scrollTop += name.getBoundingClientRect().top - top
    panel.scrollIntoView({ block: "nearest" })
  }

  return (
    <div class="instructions">
      <div class="instructions-list">
        <Show when={client.state().settings?.problems.find(({ settingId }) => settingId === ROW.setting)}>{(problem) => <div class="sheet-problem">{problem().message}</div>}</Show>
        <For each={PROMPT_SECTION_SWITCHES}>{({ id, name, description }, index) => {
          const state = createMemo(() => promptSectionState(id, props.disabled))
          return (
            <div class="sheet-row setting-row instructions-row" classList={{ shown: shown() === id, tapped: highlighted() === id }} style={{ order: index() * 2 }}
              onPointerEnter={(event) => pointAt(id, event.currentTarget)} onFocusIn={(event) => pointAt(id, event.currentTarget)}>
              <button type="button" class="sheet-row-main instructions-name" data-autofocus={id === props.start ? "" : undefined}
                aria-expanded={highlighted() === id} aria-controls={panelId} onClick={(event) => tap(id, event.currentTarget)}>
                <span class="sheet-row-label">{name}</span>
                <span class="sheet-row-detail">{state().held ?? description}</span>
              </button>
              <span class="setting-control">
                <SheetSwitch label={name} on={state().on} disabled={state().held !== undefined}
                  working={client.actions.working(settingKeys(edit({ kind: "turn", id, on: !state().on })).write)}
                  onChange={(next) => { void client.actions.applySetting(edit({ kind: "turn", id, on: next })) }} />
              </span>
            </div>
          )
        }}</For>
      </div>
      <section ref={(element) => { panel = element }} id={panelId} class="instructions-preview" classList={{ tapped: highlighted() !== undefined }} style={{ order: place() * 2 + 1 }} aria-labelledby={`${panelId}-head`}>
        <div id={`${panelId}-head`} class="instructions-head">
          <span class="sheet-row-label">{PROMPT_SECTION_SWITCHES[place()]!.name}</span>
          <span class="sheet-row-detail">{promptSectionHead(promptSectionState(shown(), props.disabled), preview())}</span>
        </div>
        <div ref={(element) => { text = element; scrollEdges(element) }} class="instructions-text scroll-edges" tabIndex={0}><div>
          <Show when={preview()} fallback={
            <Show when={chat()} fallback={<p class="instructions-remark">{PROMPT_SECTIONS_NO_CHAT}</p>}>
              <Show when={current()?.error} fallback={<p class="instructions-remark" aria-busy="true">Reading…</p>}>{(error) => <>
                <p class="instructions-remark" role="alert">Could not read the text: {describeFailure(error())}</p>
                <button class="secondary" aria-busy={reading.loading || undefined} onClick={() => { void refetch() }}>Try again</button>
              </>}</Show>
            </Show>
          }>{(section) => <>
            <Show when={section().reason}>{(reason) => <p class="instructions-remark">{reason()}</p>}</Show>
            <Index each={section().texts}>{(readerText) => <>
              <Show when={promptSectionReaderHeading(readerText().reader)}>{(heading) => <h3 class="instructions-remark">{heading()}</h3>}</Show>
              <Index each={readerText().passages}>{(passage) => <>
                <Show when={passage().on}>{(sent) => <p class="instructions-passage">{sent()}</p>}</Show>
                <Show when={passage().off}>{(instead) => <div class="instructions-replacement">
                  <span class="instructions-remark">{promptSectionOffHeading(passage())}</span>
                  <p class="instructions-passage">{instead()}</p>
                </div>}</Show>
              </>}</Index>
            </>}</Index>
          </>}</Show>
        </div></div>
      </section>
    </div>
  )
}
