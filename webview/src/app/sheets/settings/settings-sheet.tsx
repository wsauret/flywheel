import { createEffect, createMemo, createSignal, on, Show } from "solid-js"

import { useClient } from "../../client-context.js"
import { SettingTopics } from "./setting-rows.js"
import { ReadingView, Sheet } from "../sheet.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import type { SettingTopic } from "../../../../../src/protocol/settings/setting-catalog.js"

/** Search always spans all topics. Clearing it returns to the page it started on. */
export function SettingsSheet(props: { readonly suspended?: boolean } = {}) {
  const client = useClient()
  // A memo, because each publication of the page replaces its state.
  const settings = createMemo(() => client.state().panelSettings)
  const focus = client.sheetFocus()
  const [query, setQuery] = createSignal(focus?.kind === "setting" ? focus.label : "")
  const [topic, setTopic] = createSignal<SettingTopic>()
  const topics = new Map<SettingTopic, HTMLElement>()
  // A focused field on a touch screen would raise the keyboard over the topics.
  const searchFirst = matchMedia("(pointer: fine)").matches
  let backButton: HTMLButtonElement | undefined
  let search: HTMLInputElement | undefined
  const back = () => {
    if (query().trim()) {
      setQuery("")
      search?.focus({ preventScroll: true })
    } else setTopic(undefined)
  }
  createEffect(on(topic, (selected, previous) => {
    if (selected) backButton?.focus({ preventScroll: true })
    else if (previous) topics.get(previous)?.focus({ preventScroll: true })
  }, { defer: true }))

  return (
    <Sheet title={(query().trim() ? undefined : topic()) ?? KERNEL_COMMAND_NAMES.settings} onClose={client.closeSheet} suspended={props.suspended} fill
      place={query().trim() ? "search" : topic() ?? "index"}
      search={<input ref={element => { search = element }} class="sheet-search" type="search" placeholder="Search settings" aria-label="Search settings"
        value={query()} onInput={event => setQuery(event.currentTarget.value)}
        data-autofocus={searchFirst ? true : undefined} />}
      tools={<Show when={topic() || query().trim()}><button ref={element => { backButton = element }} class="ghost-text" onClick={back}>Back</button></Show>}
    >
      <ReadingView of={settings()} what="the settings" onRetry={() => { void client.actions.rereadShown() }}>
        {(current) => (
          <>
            <Show when={current().configStatus}>{(status) => <div class="sheet-problem">{status()}</div>}</Show>
            <SettingTopics client={client} current={current} query={query().trim()} topic={topic()} select={setTopic}
              topicRef={(title, element) => topics.set(title, element)} />
          </>
        )}
      </ReadingView>
    </Sheet>
  )
}
