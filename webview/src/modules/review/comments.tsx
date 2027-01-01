import { createSignal, For, Show } from "solid-js"
import type { ReviewAction, ReviewComment } from "../../../../src/protocol/modules/review/index.js"
import { Icon } from "../../app/controls/icons.js"

export interface CommentActions {
  readonly outdated: (comment: ReviewComment) => boolean
  readonly writing: boolean
  readonly locked: boolean
  readonly comment: (action: ReviewAction, done: () => void) => void
}

/** The most characters of one comment. */
const COMMENT_LIMIT = 8000

const FORMATS = [
  { label: "Bold", path: "M4 2.5h5a2.6 2.6 0 0 1 0 5.2H4zm0 5.2h5.5a2.9 2.9 0 0 1 0 5.8H4z", wrap: "**" },
  { label: "Italic", path: "M7 2.5h6M3 13.5h6M10 2.5l-4 11", wrap: "*" },
  { label: "Quote", path: "M2 3v10M5 4h9M5 8h6M5 12h8", prefix: "> " },
  { label: "Code", path: "M5 3.5 1 8l4 4.5M11 3.5 15 8l-4 4.5", wrap: "`" },
  { label: "Link", path: "M6 6l3-3a3 3 0 0 1 4 4l-3 3M10 10l-3 3a3 3 0 0 1-4-4l3-3M6 10l4-4", link: true },
  { label: "Bulleted list", path: "M2 3.5h.5M2 8h.5M2 12.5h.5M6 3.5h8M6 8h8M6 12.5h8", prefix: "- " },
] as const

function format(field: HTMLTextAreaElement, action: typeof FORMATS[number]) {
  const { value, selectionStart: start, selectionEnd: end } = field
  let from = start
  let insert: string
  let left: number
  let right: number
  if ("prefix" in action) {
    from = value.slice(0, start).lastIndexOf("\n") + 1
    const lines = value.slice(from, end)
    insert = action.prefix + lines.replaceAll(/\n(?!$)/g, `\n${action.prefix}`)
    left = start + action.prefix.length
    right = from + insert.length
  } else if ("link" in action) {
    const label = value.slice(start, end) || "link text"
    insert = `[${label}](https://)`
    left = start === end ? start + 1 : end + 3
    right = start === end ? left + label.length : start + insert.length - 1
  } else {
    insert = action.wrap + value.slice(start, end) + action.wrap
    left = start + action.wrap.length
    right = end + action.wrap.length
  }
  field.focus({ preventScroll: true })
  // Programmatic replacements bypass the textarea's maxlength.
  if (value.length - (end - from) + insert.length > COMMENT_LIMIT) return false
  field.setRangeText(insert, from, end)
  field.setSelectionRange(left, right)
  return true
}

/** The form for one comment. It owns its text, so nothing that arrives while the person types can change it. */
export function CommentForm(props: {
  /** Which lines the comment is about, such as `lines 12 to 15`. */
  readonly label: string
  /** The commented lines, once they are no longer in the diff. */
  readonly outdated: readonly string[] | undefined
  readonly locked: boolean
  readonly writing: boolean
  readonly initial?: string
  readonly selecting: boolean
  readonly onSelecting: (selecting: boolean) => void
  readonly onSave: (body: string) => void
  readonly onCancel: () => void
  readonly field: (element: HTMLTextAreaElement) => void
}) {
  let field!: HTMLTextAreaElement
  const [tooLong, setTooLong] = createSignal(false)
  const [text, setText] = createSignal(props.initial ?? "")
  const savable = () => !props.locked && text().trim() !== "" && props.outdated === undefined
  const save = () => { if (savable()) props.onSave(text().trim()) }
  return (
    <form class="review-card" aria-label={`Comment on ${props.label}`} onSubmit={event => { event.preventDefault(); save() }}
      onKeyDown={event => {
        if (event.key !== "Escape") return
        event.preventDefault()
        event.stopPropagation()
        if (text() === "") props.onCancel()
      }}>
      <div class="review-card-head">
        <Icon path="M2 2.5h12v9H7l-4 3v-3H2z" size={18} />
        <span class="review-card-title">{props.initial ? "Edit comment on" : "Add a comment on"} {props.label}</span>
        <Show when={props.outdated !== undefined}><span class="review-outdated">Outdated</span></Show>
      </div>
      <Show when={props.outdated}>{quote => <>
        <Quote lines={quote()} />
        <p class="review-note">These lines changed. Choose a line number to move your comment.</p>
      </>}</Show>
      <div class="review-editor">
        <div class="review-format" role="group" aria-label="Markdown formatting">
          <span>Write</span>
          <For each={FORMATS}>{action =>
            <button type="button" class="ghost" disabled={props.writing} title={action.label} aria-label={action.label}
              onClick={() => {
                setTooLong(!format(field, action))
                setText(field.value)
              }}>
              <Icon path={action.path} size={17} />
            </button>
          }</For>
        </div>
        <textarea ref={element => { field = element; props.field(element) }} readOnly={props.writing} rows={5} maxLength={COMMENT_LIMIT} aria-label={`Comment on ${props.label}`}
          placeholder="Leave a comment" value={text()}
          onInput={event => { setTooLong(false); setText(event.currentTarget.value) }}
          onKeyDown={event => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); save() }
          }} />
        <Show when={tooLong()}><span class="review-note" role="alert">Formatting would exceed the {COMMENT_LIMIT} character limit.</span></Show>
      </div>
      <div class="review-card-actions">
        <Show when={!props.initial}><button type="button" class="ghost-text review-extend" aria-pressed={props.selecting} disabled={props.outdated !== undefined}
          onClick={() => { props.onSelecting(!props.selecting) }}>{props.selecting ? "Choose the last line" : "Select more lines"}</button></Show>
        <button type="button" class="secondary" disabled={props.writing} onClick={() => { props.onCancel() }}>Cancel</button>
        <button type="submit" class="primary" disabled={!savable()}>Save draft</button>
      </div>
    </form>
  )
}

/** A saved comment. */
export function CommentCard(props: {
  readonly label: string
  readonly comment: ReviewComment
  readonly actions: CommentActions
  readonly detached: boolean
}) {
  const [editing, setEditing] = createSignal<ReviewComment>()
  const state = () => `${props.comment.sent ? "Sent" : "Draft"}${props.comment.resolved ? " · Resolved" : ""}`
  const change = (kind: "remove" | "resolve") => {
    const { id, revision, resolved } = props.comment
    props.actions.comment(kind === "remove" ? { kind, id, revision } : { kind, id, revision, resolved: !resolved }, () => {})
  }
  return (
    <article class="review-card" aria-label={`${state()} comment on ${props.label}`}>
      <div class="review-card-head">
        <span class="review-card-title">{state()} on {props.label}</span>
        <Show when={props.detached && props.actions.outdated(props.comment)}><span class="review-outdated">Outdated</span></Show>
      </div>
      <Show when={props.detached}><Quote lines={props.comment.anchor.quote} /></Show>
      <Show when={editing()} fallback={<>
        <div class="review-comment-body">{props.comment.body}</div>
        <div class="review-card-actions">
          <Show when={!props.comment.sent}>
            <button type="button" class="ghost-text" disabled={props.actions.locked} onClick={() => setEditing(props.comment)}>Edit</button>
            <button type="button" class="ghost-text" disabled={props.actions.locked} onClick={() => change("remove")}>Remove</button>
          </Show>
          <button type="button" class="secondary" disabled={props.actions.locked} onClick={() => change("resolve")}>{props.comment.resolved ? "Reopen" : "Resolve"}</button>
        </div>
      </>}>{original => <>
        <Show when={props.comment.revision !== original().revision}><p role="alert">This comment changed elsewhere. Copy your text before you cancel.</p></Show>
        <CommentForm initial={original().body} label={props.label} outdated={undefined} selecting={false}
          writing={props.actions.writing} locked={props.actions.locked || props.comment.revision !== original().revision} onSelecting={() => {}} field={field => { field.focus() }}
          onCancel={() => setEditing(undefined)} onSave={body => props.actions.comment({
            kind: "edit", id: original().id, revision: original().revision, body,
          }, () => setEditing(undefined))} />
      </>}</Show>
    </article>
  )
}

function Quote(props: { readonly lines: readonly string[] }) {
  return <pre class="review-quote"><For each={props.lines}>{line => `${line}\n`}</For></pre>
}
