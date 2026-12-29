import { currentOf } from "../../../../../src/protocol/client/runtime/reading/reading.js"
import { createEffect, createSignal, on, Show } from "solid-js"

import { useClient } from "../../client-context.js"
import { SettingTopics } from "./setting-rows.js"
import { Sheet, SheetLoading } from "../sheet.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import type { SettingTopic } from "../../../../../src/protocol/settings/setting-catalog.js"

/** Search always spans all topics. Clearing it returns to the page it started on. */
export function SettingsSheet(props: { readonly suspended?: boolean } = {}) {
  const client = useClient()
  const settings = () => currentOf(client.state().panelSettings)?.value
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
    <Sheet title={KERNEL_COMMAND_NAMES.settings} onClose={client.closeSheet} suspended={props.suspended} fill
      place={query().trim() ? "search" : topic() ?? "index"}
      search={<input ref={element => { search = element }} class="sheet-search" type="search" placeholder="Search settings" aria-label="Search settings"
        value={query()} onInput={event => setQuery(event.currentTarget.value)}
        data-autofocus={searchFirst ? true : undefined} />}
      tools={<Show when={topic() || query().trim()}><button ref={element => { backButton = element }} class="ghost-text" onClick={back}>Back</button></Show>}
    >
      <Show when={settings()} fallback={<SheetLoading />}>
        {(current) => (
          <>
            <Show when={current().configStatus}>{(status) => <div class="sheet-problem">{status()}</div>}</Show>
            <SettingTopics client={client} current={current} query={query().trim()} topic={topic()} select={setTopic}
              topicRef={(title, element) => topics.set(title, element)} />
          </>
        )}
      </Show>
    </Sheet>
  )
}
