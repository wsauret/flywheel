import { For, Show } from "solid-js"
import { formatBytes } from "../../../../../src/protocol/client/chat/attachments.js"
import { Icon, ICONS } from "../../controls/icons.js"
import type { createComposerAttachments } from "../attachments.js"

/** Show the draft's prepared files and let the composer open the native chooser. */
export function AttachmentPicker(props: {
  attachments: ReturnType<typeof createComposerAttachments>
  remove: (marker: string) => void
  addFiles: (files: readonly File[]) => void
  focusKey: (action: string, item: string) => string
  register: (element: HTMLInputElement) => void
}) {
  return <>
    <Show when={props.attachments.items().length > 0}>
      <div class="composer-attachments" role="list" aria-label="Attachments">
        <For each={props.attachments.items()}>
          {item => (
            <div class="attachment-chip" role="listitem" title={`${item.name ?? item.marker} · ${formatBytes(item.bytes)}`}>
              <Show when={item.preview} fallback={<span class="attachment-file"><Icon path={ICONS.file} /></span>}>
                {preview => <img class="attachment-thumb" src={preview()} alt="" />}
              </Show>
              <span class="attachment-name">{item.name ?? item.marker}</span>
              <button data-input-focus={props.focusKey("remove", item.marker)} class="attachment-remove" type="button" title="Remove" aria-label={`Remove ${item.name ?? item.marker}`} onClick={() => props.remove(item.marker)}>
                <Icon path={ICONS.close} size={12} />
              </button>
            </div>
          )}
        </For>
      </div>
    </Show>
    {/* No accept list: a file Flywheel cannot carry is refused with the reason. */}
    <input ref={props.register} type="file" multiple hidden onChange={event => {
      const files = Array.from(event.currentTarget.files ?? [])
      event.currentTarget.value = ""
      props.addFiles(files)
    }} />
  </>
}
