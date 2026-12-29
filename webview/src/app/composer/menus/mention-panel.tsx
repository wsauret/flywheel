import { Key } from "@solid-primitives/keyed"
import { batch, createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { scrollEdges } from "../../controls/scroll-edges.js"

import type { ProjectFileEntry } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import type { ClientContextValue } from "../../client-context.js"
import type { MentionToken } from "../../../../../src/protocol/client/chat/mention.js"

const DEBOUNCE_MS = 100
const ROW_LIMIT = 40

interface MentionPanelDeps {
  readonly client: ClientContextValue
  /** The token being typed, or undefined when the panel is closed. */
  readonly token: () => MentionToken | undefined
  readonly pick: (entry: ProjectFileEntry) => void
}

/** The composer's `@` panel: the project's files that match what follows
 *  the `@`, best match first, over the composer like the `/` panel. The
 *  runtime lists and ranks; this asks on each keystroke, shows, and inserts. */
export function createMentionPanel(deps: MentionPanelDeps) {
  // The files found and the query they answer, so rows of an earlier query stay in view but cannot be picked.
  const [found, setFound] = createSignal<{ readonly query: string | undefined; readonly entries: readonly ProjectFileEntry[] }>({ query: undefined, entries: [] })
  const files = () => found().entries
  const searching = () => {
    const query = deps.token()?.query
    return query !== undefined && found().query !== query
  }
  const [reading, setReading] = createSignal(false)
  /** Why the last search failed. It stays until an answer, so the panel and Retry keep their place while the next search runs. */
  const [failure, setFailure] = createSignal<string>()
  const status = () => {
    if (reading()) return files().length > 0 ? "Updating…" : "Finding files…"
    const message = failure()
    return message === undefined ? "" : `Could not list files: ${message}`
  }
  // The highlight is a file, not a place in the list. Without a choice of the person it is the best match.
  const [chosen, setChosen] = createSignal<string>()
  const active = createMemo(() => files().find(({ path }) => path === chosen()) ?? files()[0])
  /** The person moved the highlight since the query changed, so the answer keeps it. */
  let moved = false
  /** Set while an answer has changed the rows under a choice of the person.
   *  Only the file named for a key or a press then acts at once. On another
   *  file, the first one only confirms it, because it was aimed at the earlier
   *  rows (PI-INTERACTION-299). A row that moves under a still pointer also
   *  sends a mouseenter, so that confirms nothing. */
  let aimed: { readonly key: string | undefined; readonly press: string } | undefined
  /** The file under the pointer when it went down. A browser sends the click of a tap to the row that is there when the
   *  finger lifts, which is another file when an answer came in between. */
  let pressed: string | undefined
  const highlight = (path: string | undefined) => {
    moved = true
    setChosen(path)
  }
  const confirm = (path: string | undefined) => {
    aimed = undefined
    highlight(path)
  }
  let scroll: HTMLDivElement | undefined
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const open = () => deps.token() !== undefined

  const show = (query: string, entries: readonly ProjectFileEntry[]) => {
    const before = files()
    const choice = chosen()
    const same = before.length === entries.length && before.every(({ path }, place) => path === entries[place]?.path)
    aimed = choice === undefined || same ? undefined : { key: moved ? choice : entries[0]?.path, press: choice }
    const place = before.findIndex(({ path }) => path === choice)
    const neighbour = entries[Math.min(place, entries.length - 1)]?.path
    batch(() => {
      setFound({ query, entries })
      setFailure(undefined)
      setReading(false)
      if (!moved) setChosen(undefined)
      else if (!entries.some(({ path }) => path === choice)) setChosen(neighbour)
    })
  }

  const search = (query: string) => {
    // An answer that is still on its way belongs to an earlier search.
    const mine = ++generation
    setReading(true)
    void deps.client.actions.projectFiles(query, ROW_LIMIT).then((answer) => {
      if (mine !== generation) return
      if (answer.kind === "found") show(query, answer.entries)
      else batch(() => { setFailure(answer.message); setReading(false) })
    })
  }
  const retry = () => {
    const query = deps.token()?.query
    if (query !== undefined && !reading()) search(query)
  }

  createEffect(on(() => deps.token()?.query, (query) => {
    if (timer !== undefined) clearTimeout(timer)
    moved = false
    generation++
    batch(() => {
      setReading(query !== undefined)
      if (query !== undefined) return
      setFound({ query: undefined, entries: [] })
      setFailure(undefined)
      setChosen(undefined)
    })
    if (query !== undefined) timer = setTimeout(() => search(query), DEBOUNCE_MS)
  }))
  onCleanup(() => { if (timer !== undefined) clearTimeout(timer) })

  createEffect(() => {
    active()
    scroll?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" })
  })

  // The rows of an earlier query stay in view while the next one is read, but only its answer can be picked.
  const pick = (entry: ProjectFileEntry, by: "key" | "press") => {
    if (searching()) return
    if (aimed && aimed[by] !== entry.path) confirm(entry.path)
    else deps.pick(entry)
  }

  const onKeyDown = (event: KeyboardEvent): boolean => {
    const rows = files()
    const current = active()
    // Escape leaves the token as typed: the person may want a literal @.
    if (!open() || current === undefined) return false
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
    if (step === 0 && event.key !== "Enter" && event.key !== "Tab") return false
    event.preventDefault()
    if (step === 0) {
      if (searching() && failure() !== undefined) retry()
      else pick(current, "key")
    } else confirm(rows[(rows.indexOf(current) + step + rows.length) % rows.length]?.path)
    return true
  }

  const split = (path: string) => {
    const slash = path.lastIndexOf("/")
    return { dir: slash === -1 ? "" : path.slice(0, slash + 1), name: slash === -1 ? path : path.slice(slash + 1) }
  }

  const view = () => (
    // After an answer without files the panel stays closed until files match or a search fails.
    <Show when={open() && (files().length > 0 || found().query === undefined || failure() !== undefined)}>
      <div class="command-panel mention-panel">
        <div class="mention-head">
          <span>Project files</span>
          <span class="mention-status" role="status" title={status()}>{status()}</span>
          <Show when={failure() !== undefined}>
            <button type="button" class="link" aria-disabled={reading() || undefined} onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={retry}>Retry</button>
          </Show>
        </div>
        <div class="panel-scroll scroll-edges" ref={(el) => { scroll = el; scrollEdges(el) }}>
          <div class="panel-scroll-content" role="listbox" aria-label="Project files" aria-busy={reading()}>
          <Key each={files()} by="path">
            {(entry) => (
              <div
                class="panel-row"
                role="option"
                aria-selected={active()?.path === entry().path}
                data-active={active()?.path === entry().path}
                onMouseEnter={() => highlight(entry().path)}
                onPointerDown={(event) => { event.preventDefault(); pressed = entry().path }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const from = pressed
                  pressed = undefined
                  if (from === undefined || from === entry().path) pick(entry(), "press")
                }}
              >
                <span class="panel-label">
                  <span class="mention-dir">{split(entry().path).dir}</span>
                  <span class="mention-name">{split(entry().path).name}{entry().directory ? "/" : ""}</span>
                </span>
              </div>
            )}
          </Key>
          </div>
        </div>
      </div>
    </Show>
  )

  return { view, onKeyDown, open }
}
