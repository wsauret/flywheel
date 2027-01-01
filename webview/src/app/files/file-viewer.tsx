import { createMemo, createSignal, Match, onCleanup, onMount, Show, Switch } from "solid-js"

import { formatBytes } from "../../../../src/protocol/client/chat/attachments.js"
import { linkedFileTransfer, saveLinkedFile, type FileLink, type LinkedFile, type LinkedFileOutcome, type LinkedFileProgress } from "./linked-file.js"
import { describeFailure } from "../../client/format/failure-message.js"
import { useClient } from "../client-context.js"
import { createImageZoom } from "./image-viewer.js"
import { PageFrame } from "./page-frame.js"
import { SourceView, textOf } from "./source-view.js"
import { ViewerDialog } from "./viewer-dialog.js"

const IMAGE_TYPES: ReadonlyMap<string, string> = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"], ["webp", "image/webp"],
])

const nameOf = (path: string): string => path.split(/[\\/]/).findLast((part) => part !== "") ?? path
const extensionOf = (name: string): string => name.slice(name.lastIndexOf(".") + 1).toLowerCase()

/** A linked file over the chat (PI-REMOTE-059): its transfer, then the image,
 *  the isolated page, the text, or the name and size, with Save for each. A
 *  link that names a line shows a page as text too. Closing stops a transfer
 *  that still runs. */
export function FileViewer(props: { readonly link: FileLink; readonly onClose: () => void }) {
  const client = useClient()
  const { link } = props
  const transfer = linkedFileTransfer(client.connection, link)
  const closed = new AbortController()
  onCleanup(() => { closed.abort() })
  const [progress, setProgress] = createSignal<LinkedFileProgress>()
  const [outcome, setOutcome] = createSignal<LinkedFileOutcome>()
  let close!: HTMLButtonElement
  const read = () => {
    setProgress(undefined)
    setOutcome(undefined)
    void transfer.read(closed.signal, setProgress).then((settled) => { if (settled) setOutcome(settled) })
  }
  onMount(read)
  const readAgain = () => {
    // The pressed button leaves with the failure. Close stays through every state.
    close.focus()
    read()
  }

  const file = createMemo(() => { const value = outcome(); return value?.kind === "ready" ? value.file : undefined })
  const failure = createMemo(() => { const value = outcome(); return value?.kind === "failed" ? value : undefined })
  const [broken, setBroken] = createSignal(false)
  const imageType = (value: LinkedFile) => broken() ? undefined : IMAGE_TYPES.get(extensionOf(value.name))
  const kind = createMemo(() => {
    const value = file()
    if (value === undefined) return undefined
    if (imageType(value) !== undefined) return "image"
    return link.line === undefined && ["html", "htm"].includes(extensionOf(value.name)) ? "page" : "other"
  })
  // An empty file has no line to show, so its size says more.
  const text = createMemo(() => { const value = file(); return value !== undefined && kind() === "other" && value.bytes.byteLength > 0 ? textOf(value.bytes) : undefined })
  const zoom = createImageZoom()
  const Image = (view: { readonly file: LinkedFile }) => {
    const url = URL.createObjectURL(new Blob([view.file.bytes], { type: imageType(view.file) ?? "" }))
    onCleanup(() => { URL.revokeObjectURL(url) })
    // A file that is no image, whatever its name says, can still be saved.
    return zoom.view(() => url, () => view.file.name, () => setBroken(true))
  }
  // A notice of the client would lie under the modal, so the viewer says it.
  const [unsaved, setUnsaved] = createSignal<string>()
  const [saving, setSaving] = createSignal(false)
  const save = async (value: LinkedFile) => {
    // A browser refuses a second share while the share sheet is open.
    if (saving()) return
    setSaving(true)
    setUnsaved(undefined)
    try {
      await saveLinkedFile(value)
    } catch (cause) {
      setUnsaved(`This file was not saved: ${describeFailure(cause)}`)
    } finally {
      setSaving(false)
    }
  }

  return <ViewerDialog label={file()?.name ?? nameOf(link.path)} detail={file()?.path ?? progress()?.path ?? link.path} closeLabel="Close file"
    onClose={props.onClose} dialogRef={zoom.dialogRef} closeRef={(element) => { close = element }} onKeyDown={(event) => { if (kind() === "image") zoom.onKeyDown(event) }}
    actions={<Show when={file()}>{(value) => <button class="secondary" aria-busy={saving() || undefined} onClick={() => { void save(value()) }}>Save</button>}</Show>}>
    <Show when={unsaved()}>{(message) => <p role="alert">{message()}</p>}</Show>
    <Switch>
      <Match when={failure()}>{(shown) => <div class="viewer-body">
        <p role="alert">{shown().message}</p>
        <Show when={shown().again}><button class="secondary" onClick={readAgain}>Try again</button></Show>
      </div>}</Match>
      <Match when={outcome() === undefined}><div class="viewer-body">
        <p role="status">Opening file…</p>
        {/* A bar with no value moves, and one with a value of zero looks stopped. */}
        <Show when={progress()} fallback={<progress aria-label="File transfer" />}>
          {(shown) => <progress aria-label="File transfer" max={shown().size || 1} value={shown().received} />}
        </Show>
        <button class="secondary" onClick={props.onClose}>Cancel</button>
      </div></Match>
      <Match when={kind() === "image" && file()}>{(value) => <Image file={value()} />}</Match>
      <Match when={kind() === "page" && file()}>{(value) => <PageFrame html={new TextDecoder().decode(value().bytes)} label={value().name} source={client.host.capabilities.pageFrame} />}</Match>
      <Match when={text()}>{(shown) => <SourceView text={shown()} line={link.line} />}</Match>
      <Match when={file()}>{(value) => <div class="viewer-body"><p>{formatBytes(value().bytes.byteLength)}</p></div>}</Match>
    </Switch>
  </ViewerDialog>
}
