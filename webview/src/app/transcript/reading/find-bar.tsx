import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"

import { createTranscriptFind, type FindPage } from "../../../../../src/protocol/client/chat/transcript-find.js"
import { compileFind, TRANSCRIPT_FIND_LIMIT } from "../../../../../src/protocol/transcript/transcript-find.js"
import { useFindTarget } from "./find-target.js"
import type { TranscriptSearchHit, TranscriptSearchResult } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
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
  const [result, setResult] = createSignal<TranscriptSearchResult | undefined>()
  const [hits, setHits] = createSignal<TranscriptSearchHit[]>([])
  const [active, setActive] = createSignal(-1)
  const [busy, setBusy] = createSignal(false)
  let input: HTMLInputElement | undefined
  let generation = 0
  let move = 0
  const reader = createTranscriptFind({
    query: request => client.connection.query(request),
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
  createEffect(on([pattern, compiled, exactSession, thinking], ([options, kind, sessionId, includeThinking]) => {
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
  onCleanup(() => { generation++; reader.reset() })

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
    if (!found) return "…"
    if (!found.matches.length) return "No matches"
    return `${(found.cursor ?? -1) + 1}/${found.more ? `${TRANSCRIPT_FIND_LIMIT}+` : found.matches.length}`
  }

  const run = async (pageNumber: number): Promise<void> => {
    const text = query().trim()
    const sessionId = client.state().sessionId
    const mine = ++generation
    setBusy(true)
    try {
      const next = await client.actions.searchTranscripts({ query: text, page: pageNumber, ...(scope() === "session" && sessionId !== undefined ? { sessionId } : {}) })
      if (mine !== generation) return
      setResult(next)
      setHits(pageNumber === 1 ? [...next.hits] : [...hits(), ...next.hits])
      if (pageNumber === 1) setActive(next.hits.length > 0 ? 0 : -1)
    } finally {
      if (mine === generation) setBusy(false)
    }
  }
  // A search per keystroke would race its own answers; the last one wins
  // through the generation, and the pause keeps most of them from leaving.
  const rankedSession = createMemo(() => scope() === "session" ? session() : undefined)
  createEffect(on([query, scope, rankedSession], () => {
    generation++
    setBusy(false)
    setHits([])
    setActive(-1)
    setResult(undefined)
    if (each() || !query().trim()) return
    const timer = setTimeout(() => { void run(1) }, DEBOUNCE_MS)
    onCleanup(() => clearTimeout(timer))
  }))

  const open = async (index: number): Promise<void> => {
    const hit = hits()[index]
    if (!hit) return
    const mine = ++move
    setActive(index)
    const blockId = await client.actions.openAround(hit.sessionId, hit.entryId)
    if (mine === move) client.markBlock(blockId)
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault()
      props.onClose()
    } else if (event.target !== input || event.isComposing) return
    else if (event.altKey && ["c", "r"].includes(event.key.toLowerCase())) {
      event.preventDefault()
      setScope("each")
      if (event.key.toLowerCase() === "c") setMatchCase(value => !value)
      else setRegex(value => !value)
    } else if (each() && ["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault()
      void step(event.key === "ArrowUp" || (event.key === "Enter" && event.shiftKey) ? -1 : 1)
    } else if (event.key === "Enter") {
      event.preventDefault()
      void open(active() < 0 ? 0 : active())
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const count = hits().length
      if (count === 0) return
      const next = (active() + (event.key === "ArrowDown" ? 1 : count - 1)) % count
      void open(next)
    }
  }
  const more = () => {
    const current = result()
    return current !== undefined && hits().length < current.total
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
          <Show when={each()}>{status()}</Show>
          <Show when={result()}>{(current) => <>{current().total === 0 ? "No matches" : `${active() + 1} of ${current().total}`}</>}</Show>
        </span>
        <Show when={each()}>
          <button type="button" class="ghost" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!page()?.matches.length} onMouseDown={event => event.preventDefault()} onClick={() => { void step(-1) }}><Icon path={ICONS.arrowUp} /></button>
          <button type="button" class="ghost" aria-label="Next match" title="Next match (Enter)" disabled={!page()?.matches.length} onMouseDown={event => event.preventDefault()} onClick={() => { void step(1) }}><Icon path={ICONS.arrowDown} /></button>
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
        </Show>
      </div>
      <Show when={hits().length > 0}>
        <div class="find-hits scroll-edges" ref={coverTranscript} role="listbox" aria-label="Matches" aria-busy={busy()}>
          <ul class="find-list">
          <For each={hits()}>
            {(hit, index) => (
              <li role="option" aria-selected={active() === index()} classList={{ active: active() === index() }} onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={() => { void open(index()) }}>
                <span class="find-hit-who">{roleLabel(hit.role)}</span>
                <span class="find-hit-text">{snippet(hit.snippet)}</span>
                <Show when={scope() === "project"}><span class="find-hit-session">{sessionTitle(hit)}</span></Show>
              </li>
            )}
          </For>
          <Show when={more()}>
            <li class="find-more"><button type="button" class="ghost-text" aria-busy={busy()} onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={() => {
              // A search on its way already answers this tap; a second page
              // request for the same page would add its hits twice.
              if (!busy()) void run((result()?.page ?? 1) + 1)
            }}>{busy() ? "Loading…" : "More"}</button></li>
          </Show>
          </ul>
        </div>
      </Show>
    </div>
  )
}
