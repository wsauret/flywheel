import { Key } from "@solid-primitives/keyed"
import { batch, createComputed, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"

import { createTranscriptFind, type FindPage } from "../../../../../src/protocol/client/chat/transcript-find.js"
import { compileFind, TRANSCRIPT_FIND_LIMIT } from "../../../../../src/protocol/transcript/transcript-find.js"
import { useFindTarget } from "./find-target.js"
import type { TranscriptSearchHit } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { currentOf, firstReadWords, hold, IDLE, newerOf, newerWords, READING, readingOf, readingWords, shownOf, standsIn, type Held } from "../../../../../src/protocol/runtime/reading.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { ReadingView } from "../../sheets/sheet.js"
import { sessionNoun, summaryOf } from "../../../client/session/view-state.js"
import type { RuntimeSession } from "../../../client/session/session.js"
import { useClient } from "../../client-context.js"
import { Icon, ICONS } from "../../controls/icons.js"
import { publishPaneHeight } from "../transcript-scroll.js"
import { scrollEdges } from "../../controls/scroll-edges.js"
import "../../../styles/find.css"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import { transcriptSnippetParts } from "../../../../../src/protocol/transcript/search-snippet.js"

const DEBOUNCE_MS = 200

/** A ranked hit under a key that a repeated read gives it again. One entry can hold several hits. */
interface RankedHit {
  readonly key: string
  readonly hit: TranscriptSearchHit
}

/** The hits of one search, as far as the person paged them. */
interface RankedHits {
  readonly rows: readonly RankedHit[]
  readonly total: number
  readonly page: number
  /** The search ran over every session, so each row names its own. */
  readonly named: boolean
}

function rankHits(hits: readonly TranscriptSearchHit[]): readonly RankedHit[] {
  const seen = new Map<string, number>()
  return hits.map((hit) => {
    const id = `${hit.sessionId}\0${hit.entryId}`
    const place = seen.get(id) ?? 0
    seen.set(id, place + 1)
    return { key: `${id}\0${place}`, hit }
  })
}

/** The find option that this key switches: Alt+C matches case, and Alt+R searches with a regular expression. On a Mac,
 *  Option types another character, such as ç with C, so a key that types no plain letter counts by its place on the keyboard.
 *  Ctrl+Alt is AltGr, which types text. */
function optionOf(event: KeyboardEvent): "case" | "regex" | undefined {
  if (!event.altKey || event.ctrlKey || event.metaKey) return undefined
  const key = /^[a-z]$/i.test(event.key) ? `Key${event.key.toUpperCase()}` : event.code
  return key === "KeyC" ? "case" : key === "KeyR" ? "regex" : undefined
}

/** Finding words in transcripts: a bar over the transcript with the query,
 *  the scope, and the count, and under it the ranked hits. Picking one lands
 *  the transcript on the block that holds it, in whichever session, and the
 *  bar and its hits stay so the next hit is one key away, as a desktop find
 *  bar stays. The runtime does the search; this only asks, shows, and steps. */
export function FindBar(props: { readonly query: string; readonly onClose: () => void; readonly onTranscriptChange?: RuntimeSession["onTranscriptChange"] }) {
  const client = useClient()
  // The query the bar opens with; the person edits it from there.
  const [query, setQuery] = createSignal(untrack(() => props.query))
  const [scope, setScope] = createSignal<"session" | "project" | "each">("session")
  const each = () => scope() === "each"
  const noun = () => sessionNoun(summaryOf(client.state(), client.state().sessionId)?.kind)
  const [regex, setRegex] = createSignal(false)
  const [matchCase, setMatchCase] = createSignal(false)
  const [page, setPage] = createSignal<FindPage>()
  const [failed, setFailed] = createSignal(false)
  const target = useFindTarget()
  const session = createMemo(() => client.state().sessionId)
  const thinking = createMemo(() => each() && client.state().settings?.showThinking === true)
  const pattern = createMemo(() => ({ pattern: query(), regex: regex(), matchCase: matchCase() }))
  const compiled = createMemo(() => each() ? compileFind(pattern()).kind : "empty")
  /** Counts the person's retries of a failed find. */
  const [tries, setTries] = createSignal(0)
  let input: HTMLInputElement | undefined
  let move = 0
  const reader = createTranscriptFind({
    query: client.connection.query,
    publish: value => {
      setPage(value)
      setFailed(false)
      if (value?.cursor === undefined) {
        move++
        if (target?.[0]()) {
          target[1](undefined)
          client.markBlock(undefined)
        }
      }
    },
    fail: error => {
      setFailed(true)
      client.report("warning", `Find failed: ${error instanceof Error ? error.message : String(error)}`)
    },
  })
  const exactSession = createMemo(() => each() ? session() : undefined)
  createEffect(on([pattern, compiled, exactSession, thinking, tries], ([options, kind, sessionId, includeThinking]) => {
    reader.reset(kind === "ready" && sessionId !== undefined
      ? { sessionId, request: { ...options, includeThinking, includeContext: true } } : undefined)
  }))
  // While the reader is on a saved page, new output updates status without
  // advancing that page's applied position.
  createEffect(on(exactSession, sessionId => {
    if (!sessionId || !props.onTranscriptChange) return
    onCleanup(props.onTranscriptChange((id, change) => {
      if (id === sessionId && (change.kind === "deltas" || change.kind === "status" || change.kind === "window")) reader.outputChanged()
    }))
  }))
  onCleanup(() => reader.reset())

  const step = async (direction: 1 | -1) => {
    const hit = reader.move(direction)
    const sessionId = session()
    if (!hit || !sessionId) return
    const mine = ++move
    const blockId = await client.actions.openAround(sessionId, hit.blockId, "block")
    if (mine !== move || sessionId !== session()) return
    if (blockId === undefined) return client.report("warning", "This match is no longer available.")
    batch(() => {
      if (hit.context) target?.[1]({ sessionId, blockId, context: hit.context })
      client.markBlock(blockId)
    })
  }
  const status = () => {
    if (compiled() === "empty") return ""
    if (compiled() === "bad-pattern") return "Bad pattern"
    if (!session()) return "No session"
    if (failed()) return "Find failed"
    const found = page()
    if (!found) return firstReadWords("")
    if (found.earlier) return newerWords("reading")
    if (!found.matches.length) return "No matches"
    return `${(found.cursor ?? -1) + 1}/${found.more ? `${TRANSCRIPT_FIND_LIMIT}+` : found.matches.length}`
  }

  // Another query, scope or session is another search. Its hits keep the place of the last ones until they are read.
  const search = createMemo(() => {
    const text = query().trim()
    if (each() || text === "") return undefined
    const sessionId = scope() === "session" ? session() : undefined
    return { key: JSON.stringify([scope(), sessionId, text]), text, sessionId, named: scope() === "project" }
  }, undefined, { equals: (a, b) => a?.key === b?.key })
  type RankedSearch = NonNullable<ReturnType<typeof search>>
  // A search per keystroke would reach the runtime for every letter, so each waits for a pause in the typing. The search
  // asked last stays asked during the pause, so an edit that is taken back keeps its pages and reads nothing.
  const [asked, setAsked] = createSignal<{ readonly search: RankedSearch; readonly pages: number }>()
  createEffect(on(search, (wanted) => {
    if (wanted === undefined) { setAsked(undefined); return }
    if (untrack(asked)?.search.key === wanted.key) return
    const timer = setTimeout(() => setAsked({ search: wanted, pages: 1 }), DEBOUNCE_MS)
    onCleanup(() => clearTimeout(timer))
  }))
  const readHits = async (wanted: RankedSearch, pages: number): Promise<RankedHits> => {
    const read = (number: number) => client.actions.searchTranscripts({ query: wanted.text, page: number, ...(wanted.sessionId === undefined ? {} : { sessionId: wanted.sessionId }) })
    // More adds one page to the hits of the same search; any other read takes every page again.
    const held = currentOf(untrack(answer.held))?.value
    const kept = held?.page === pages - 1 ? held : undefined
    const hits = kept?.rows.map((row) => row.hit) ?? []
    let total = 0
    for (let number = kept ? pages : 1; number <= pages; number += 1) {
      const next = await read(number)
      hits.push(...next.hits)
      total = next.total
    }
    return { rows: rankHits(hits), total, page: pages, named: wanted.named }
  }
  const answer = createReading(client.connection, () => {
    const request = asked()
    return request && { key: request.search.key, revision: request.pages, read: () => readHits(request.search, request.pages) }
  })
  const ranked = createMemo<Held<RankedHits>>((previous) => {
    const key = search()?.key
    return hold(previous, key, key === asked()?.search.key ? readingOf(answer.held()) : READING)
  }, IDLE)
  const shown = () => shownOf(ranked())
  const rows = () => shown()?.rows ?? []
  const waiting = () => standsIn(ranked())
  const reading = () => newerOf(ranked())?.kind === "reading"
  /** The search whose hits, or whose failure, hang over the transcript. A failure hangs there while its Retry reads. */
  const hangs = createMemo<string | undefined>((last) => {
    const held = ranked()
    if (held.kind === "idle") return undefined
    if (held.kind === "ready") return held.value.rows.length > 0 ? held.scope : undefined
    return held.kind === "failed" || held.scope === last ? held.scope : undefined
  })

  // The highlight is a hit, not a place in the list. Without a choice of the person it is the best match.
  const [chosen, setChosen] = createSignal<string>()
  const active = createMemo(() => Math.max(0, rows().findIndex(({ key }) => key === chosen())))
  /** A reread took the chosen hit away, so the next key or press on the hit in its place only confirms it (PI-INTERACTION-299). */
  let unsettled = false
  /** The hit under the pointer when it went down: a click can reach a row that an answer put in its place. */
  let pressed: string | undefined
  createComputed(on(ranked, (now, before) => {
    const choice = untrack(chosen)
    if (now.kind !== "ready" || before?.kind !== "ready" || now.value === before.value || choice === undefined || now.value.rows.some(({ key }) => key === choice)) return
    // The person who changed the search looks for its best match, not for a neighbour of the last hit.
    const place = now.scope === before.scope ? before.value.rows.findIndex(({ key }) => key === choice) : -1
    unsettled = place >= 0
    setChosen(place < 0 ? undefined : now.value.rows[Math.min(place, now.value.rows.length - 1)]?.key)
  }))

  const open = async (index: number): Promise<void> => {
    const row = currentOf(ranked())?.value.rows[index]
    if (row === undefined) return
    setChosen(row.key)
    if (unsettled) { unsettled = false; return }
    const { hit } = row
    const mine = ++move
    const blockId = await client.actions.openAround(hit.sessionId, hit.entryId)
    if (mine === move) client.markBlock(blockId)
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    const option = optionOf(event)
    if (event.key === "Escape") {
      event.preventDefault()
      props.onClose()
    } else if (event.target !== input || event.isComposing) return
    else if (option !== undefined) {
      event.preventDefault()
      setScope("each")
      if (option === "case") setMatchCase(value => !value)
      else setRegex(value => !value)
    } else if (each() && ["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault()
      void step(event.key === "ArrowUp" || (event.key === "Enter" && event.shiftKey) ? -1 : 1)
    } else if (event.key === "Enter") {
      event.preventDefault()
      void open(active())
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const count = rows().length
      if (count === 0) return
      const next = (active() + (event.key === "ArrowDown" ? 1 : count - 1)) % count
      void open(next)
    }
  }
  const more = () => rows().length < (shown()?.total ?? 0)
  const readMore = () => {
    const shownPages = currentOf(ranked())?.value.page
    const request = asked()
    // A read on its way answers this tap too.
    if (shownPages === undefined || request === undefined || reading()) return
    // The next page was asked for and did not come, so it is read again.
    if (request.pages > shownPages) void answer.refresh()
    else setAsked({ search: request.search, pages: shownPages + 1 })
  }
  const retry = () => { void answer.refresh(); input?.focus() }
  const rankedStatus = () => {
    const found = shown()
    if (waiting() || found === undefined) return readingWords(ranked(), "") ?? ""
    return found.total === 0 ? "No matches" : `${active() + 1} of ${found.total}`
  }
  const roleLabel = (role: TranscriptSearchHit["role"]): string =>
    role === "user" ? "You" : role === "assistant" ? "Flywheel" : role === "tool" ? "Tool" : "Summary"
  /** The snippet's bracketed matches as emphasis; the rest as text. */
  const snippet = (text: string) => <For each={transcriptSnippetParts(text)}>{(part) => part.match ? <mark>{part.text}</mark> : <>{part.text}</>}</For>
  // The hits hang over the top of the transcript and stay open after a pick,
  // so the pane learns their height while they show, and a landing centers
  // its row in the part of the transcript that they leave visible.
  const coverTranscript = (hitList: HTMLElement): void => {
    scrollEdges(hitList)
    onMount(() => {
      onCleanup(publishPaneHeight(hitList, "--fw-find-hits-height"))
    })
  }
  const sessionTitle = (hit: TranscriptSearchHit): string =>
    hit.sessionTitle ?? summaryOf(client.state(), hit.sessionId)?.title ?? hit.sessionId

  return (
    <div class="find" role="search" aria-label={KERNEL_COMMAND_NAMES.find} onKeyDown={onKeyDown}>
      <div class="find-bar">
        <Icon path={ICONS.search} size={13} />
        <input
          ref={(el) => { input = el; queueMicrotask(() => el.focus()) }}
          type="search"
          placeholder={KERNEL_COMMAND_NAMES.find}
          aria-label={KERNEL_COMMAND_NAMES.find}
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <span class="find-count" aria-live="polite">
          {each() ? status() : rankedStatus()}
        </span>
        <Show when={each()}>
          <button type="button" class="ghost" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!page()?.matches.length} aria-disabled={page()?.earlier} onMouseDown={event => event.preventDefault()} onClick={() => { void step(-1) }}><Icon path={ICONS.arrowUp} /></button>
          <button type="button" class="ghost" aria-label="Next match" title="Next match (Enter)" disabled={!page()?.matches.length} aria-disabled={page()?.earlier} onMouseDown={event => event.preventDefault()} onClick={() => { void step(1) }}><Icon path={ICONS.arrowDown} /></button>
        </Show>
        <button type="button" class="ghost" title="Close (Esc)" aria-label="Close find" onClick={props.onClose}><Icon path={ICONS.close} /></button>
      </div>
      <div class="find-options">
        <div class="find-scope" role="radiogroup" aria-label="Where to search">
          <button type="button" role="radio" aria-checked={scope() === "session"} classList={{ on: scope() === "session" }} onClick={() => { setScope("session"); input?.focus() }}>{`This ${noun()}`}</button>
          <button type="button" role="radio" aria-checked={scope() === "project"} classList={{ on: scope() === "project" }} onClick={() => { setScope("project"); input?.focus() }}>All sessions</button>
          <button type="button" role="radio" title={`Find each occurrence in this ${noun()}`} aria-checked={each()} classList={{ on: each() }} onClick={() => { setScope("each"); input?.focus() }}>Each match</button>
        </div>
        <Show when={each()}>
          <div class="find-scope">
            <button type="button" title="Match case (Alt+C)" aria-label="Match case" aria-pressed={matchCase()} classList={{ on: matchCase() }} onClick={() => { setMatchCase(value => !value); input?.focus() }}>Aa</button>
            <button type="button" title="Regular expression (Alt+R)" aria-label="Regular expression" aria-pressed={regex()} classList={{ on: regex() }} onClick={() => { setRegex(value => !value); input?.focus() }}>.*</button>
          </div>
          <button type="button" class="ghost-text find-retry" classList={{ offered: failed() }} onMouseDown={event => event.preventDefault()} onClick={() => { setTries(count => count + 1); input?.focus() }}>Retry</button>
        </Show>
      </div>
      <Show when={hangs() !== undefined}>
        <div class="find-hits scroll-edges" ref={coverTranscript}>
          <ReadingView of={ranked()} what="matches" onRetry={retry}>{(found) =>
            <ul class="find-list" role="listbox" aria-label="Matches" aria-busy={reading()}>
              <Key each={found().rows} by="key">{(row, index) => {
                const { key } = row()
                const hit = () => row().hit
                return (
                  <li role="option" aria-selected={active() === index()} aria-disabled={waiting() || undefined} classList={{ active: active() === index() }}
                    onPointerDown={(event) => { event.preventDefault(); pressed = key }} onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { const from = pressed; pressed = undefined; if (from === undefined || from === key) void open(index()) }}>
                    <span class="find-hit-who">{roleLabel(hit().role)}</span>
                    <span class="find-hit-text">{snippet(hit().snippet)}</span>
                    <Show when={found().named}><span class="find-hit-session">{sessionTitle(hit())}</span></Show>
                  </li>
                )
              }}</Key>
              <Show when={more()}>
                <li class="find-more">
                  <button type="button" class="ghost-text" aria-busy={reading()} aria-disabled={waiting() || undefined} onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={readMore}>More</button>
                </li>
              </Show>
            </ul>
          }</ReadingView>
        </div>
      </Show>
    </div>
  )
}
