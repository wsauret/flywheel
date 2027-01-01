import { Key } from "@solid-primitives/keyed"
import { createComputed, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { isOutdated } from "../../../../src/protocol/modules/review/anchors.js"
import { acrossLanes } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { createReviewClient, reviewTransport, type ReviewClient } from "../../../../src/protocol/modules/review/client.js"
import type { ReviewComment, ReviewFinishRequest, ReviewFolder, ReviewFrame, ReviewRepository, ReviewResult, ReviewViewState } from "../../../../src/protocol/modules/review/index.js"
import { currentOf, hold, IDLE, newestAttempt, readingOf, type Held } from "../../../../src/protocol/runtime/reading.js"
import { useClient } from "../../app/client-context.js"
import type { WorkspacePlace } from "../../app/screens/workspace-navigation.js"
import { ReadingView } from "../../app/sheets/sheet.js"
import { WorkspaceSurface } from "../../app/sheets/workspace/workspace-surface.js"
import type { FileActions } from "./file-diff.js"
import { ReviewPane } from "./review-pane.js"

export function ReviewWorkspace(props: { readonly place: WorkspacePlace }) {
  const client = useClient()
  const { connection } = client
  const [revision, update] = createSignal(0)
  const review = createReviewClient(reviewTransport(connection, (attempt, signal) => acrossLanes(connection, attempt, signal)), () => update(n => n + 1))
  const selected = createMemo(() => client.state().sessionId)
  createComputed(on(selected, id => { if (id) void review.open(id); else review.close() }))
  onCleanup(review.close)
  const domain = createMemo(() => client.state().modules.review_view)
  createComputed(on([selected, domain], ([id, view]) => { if (id) review.receive(view ?? null) }))
  const running = createMemo(() => client.state().busy)
  createComputed(on([selected, running], ([id, busy], before) => {
    if (id && before?.[0] === id && before[1] && !busy) void review.refresh()
  }))
  const state = createMemo(() => { revision(); return review.state() })
  // The client owns changes of scope within a chat. Only the dock needs to hold a different chat during a switch.
  const reading = createMemo<Held<{ id: string; frame: ReviewFrame; comments: readonly ReviewComment[] }>>(previous => {
    const id = selected()
    if (!id) return IDLE
    const answer = state().reading
    if (answer.kind !== "ready") return hold(previous, id, readingOf(answer))
    return hold(previous, id, { kind: "ready", newer: answer.newer, value: { id, frame: answer.value, comments: state().view?.comments ?? [] } })
  }, IDLE)
  return <WorkspaceSurface title="Review" place={props.place} pane onClose={client.closeSheet}>
    <ReadingView of={reading()} what="the changes" idle="Select a session to review." onRetry={() => { void review.refresh() }}>
      {shown => <Show when={shown().id} keyed>{id =>
        <SessionReview review={review} frame={shown().frame} comments={shown().comments}
          locked={selected() !== id || !currentOf(reading()) || !!newestAttempt(state().reading)} />
      }</Show>}
    </ReadingView>
  </WorkspaceSurface>
}

function SessionReview(props: {
  readonly review: ReviewClient
  readonly frame: ReviewFrame
  readonly comments: readonly ReviewComment[]
  readonly locked: boolean
}) {
  const client = useClient()
  const [picked, pick] = createSignal<string>()
  const [working, setWorking] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()
  const locked = () => props.locked || working()
  const drafts = createMemo(() => props.comments.filter(comment => !comment.sent).length)
  const mutate = async (call: () => Promise<ReviewResult<ReviewViewState>>, done: () => void) => {
    if (locked()) return
    setProblem(undefined)
    setWorking(true)
    const answer = await call()
    setWorking(false)
    if (answer.ok) done()
    else setProblem(answer.error)
  }
  // Disappearing repositories still own their unsaved forms and their saved quotes.
  const repositories = createMemo<readonly ReviewRepository[]>(previous => {
    const result = new Map(props.frame.repositories.map(repo => [repo.id, repo]))
    for (const repo of previous) if (!result.has(repo.id)) result.set(repo.id, { ...repo, files: [], folders: [], cut: false })
    for (const { repositoryId } of props.comments) if (!result.has(repositoryId)) {
      result.set(repositoryId, { id: repositoryId, label: "Earlier changes", files: [], folders: [], cut: false })
    }
    return [...result.values()]
  }, [])
  const selected = createMemo(() => repositories().find(repo => repo.id === picked()) ?? repositories()[0])
  type Version = ReviewFinishRequest["files"][number]
  const [shown, setShown] = createSignal<readonly Version[]>([])
  const [folders, setFolders] = createSignal(new Map<string, ReviewFolder>())
  const versionKey = ({ repositoryId, fileId, version }: Version) => JSON.stringify([repositoryId, fileId, version])
  createComputed(on(() => props.frame, (frame, previous) => {
    setFolders(new Map())
    setProblem(undefined)
    // A collapsed or off-screen diff cannot report itself again. Lazy files need a fresh listing.
    if (frame.scope !== previous?.scope) { setShown([]); return }
    const listed = new Set(frame.repositories.flatMap(repo => repo.files.map(file =>
      versionKey({ repositoryId: repo.id, fileId: file.id, version: file.version }))))
    setShown(all => all.filter(file => listed.has(versionKey(file))))
  }))
  const finish = () => {
    const files = shown()
    if (files.length) void mutate(() => props.review.finish(files), () => { void props.review.refresh("since") })
  }
  const empty = () => props.frame.scope === "since" ? "No changes since your last review." : "No changes to review."
  return <div class="review-workspace">
    <header class="review-controls" aria-busy={locked()}>
      <div class="review-scope">
        <button type="button" disabled={locked()} aria-pressed={props.frame.scope === "all"}
          onClick={() => { void props.review.refresh("all") }}>All changes</button>
        <button type="button" disabled={locked() || props.frame.checkpoint === null} aria-pressed={props.frame.scope === "since"}
          onClick={() => { void props.review.refresh("since") }}>Since last review</button>
      </div>
      <button type="button" class="ghost-text" disabled={working()} onClick={() => { void props.review.refresh() }}>Refresh</button>
      <button type="button" class="primary" disabled={locked() || !shown().length}
        title={`Mark ${shown().length} displayed files reviewed`} onClick={finish}>Finish review</button>
      <Show when={drafts()}>
        <button type="button" class="secondary" disabled={locked()} onClick={() => { void mutate(props.review.send, () => {}) }}>
          {`Send ${drafts()} ${drafts() === 1 ? "comment" : "comments"}`}
        </button>
      </Show>
      <Show when={repositories().length > 1}>
        <select aria-label="Repository" onChange={event => pick(event.currentTarget.value)}>
          <Key each={repositories()} by="id">{(repo, index) =>
            <option value={repo().id} selected={repo().id === selected()?.id}>{index() + 1}. {repo().label}</option>
          }</Key>
        </select>
      </Show>
      <Show when={problem()}>{message => <p role="alert">{message()}</p>}</Show>
      <For each={props.frame.warnings}>{warning => <p role="alert">{warning}</p>}</For>
      <Show when={selected()?.cut || [...folders().values()].some(folder => folder.cut)}><p role="alert">Only part of the file list is available.</p></Show>
    </header>
    <Show when={!repositories().length}><p class="review-empty">{empty()}</p></Show>
    <Key each={repositories()} by="id">{repo => {
      const id = repo().id
      const key = (folderId: string) => JSON.stringify([id, folderId])
      const files = createMemo(() => [...repo().files, ...repo().folders.flatMap(folder => folders().get(key(folder.id))?.files ?? [])])
      const openFolder = async (path: string) => {
        const folder = repo().folders.find(item => item.path === path)
        if (!folder || locked()) return
        const frame = props.frame
        setWorking(true)
        const answer = await props.review.folder(id, folder.id)
        setWorking(false)
        if (props.frame !== frame) return
        if (answer.ok) setFolders(all => new Map(all).set(key(folder.id), answer.value))
        else setProblem(answer.error)
      }
      const actions: FileActions = {
        repositoryId: id,
        outdated: comment => isOutdated(props.frame, comment),
        get snapshot() { return props.frame.snapshot },
        get writing() { return working() },
        get locked() { return locked() },
        openFile: client.actions.canOpenFiles ? file => { if (!locked() && file.editorDirectory) client.actions.openFile(file.path, file.editorDirectory) } : undefined,
        comment: (action, done) => { void mutate(() => props.review.comment(action), done) },
        displayed(file) {
          setShown(all => all.some(item => item.repositoryId === id && item.fileId === file.id)
            ? all : [...all, { repositoryId: id, fileId: file.id, version: file.version }])
        },
        load(file, whole, accept) {
          let active = true
          void props.review.patch(id, file.id, whole).then(answer => {
            if (!active) return
            accept(answer)
          })
          return () => { active = false; props.review.cancelPatch(id, file.id) }
        },
      }
      return <ReviewPane files={files()} hidden={selected()?.id !== id} actions={actions}
        folders={repo().folders.filter(folder => !folders().has(key(folder.id)))} openFolder={path => { void openFolder(path) }}
        comments={props.comments.filter(comment => comment.repositoryId === id)} empty={empty()} />
    }}</Key>
  </div>
}