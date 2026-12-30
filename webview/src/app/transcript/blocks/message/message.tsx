import { createEffect, createMemo, on, Show, untrack } from "solid-js"

import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { messageSenderLabel, PERSON_WORDS_LABEL } from "../../../../../../src/protocol/client/chat/message-sender.js"
import type { HydratedOutputBlockBody } from "../../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { ImageBoxes } from "./image-boxes.js"
import { PersonText } from "./person-text.js"
import type { BlockDisclosure } from "../block-disclosure.js"

/** One message of the person or of the session that wrote it. The row lives as
 *  long as its message does, from this client's own copy through the runtime's
 *  queued and settled rows, so it keeps the pictures it has until a fetched
 *  body brings them again. */
export function UserMessage(props: {
  block: Extract<FrontendOutputBlock, { kind: "userMessage" }>
  body?: HydratedOutputBlockBody | undefined
  onHydrate: (blockId: string) => void
  sessionId: string
  disclosure: BlockDisclosure
  initialMessageLabel?: string | undefined
  /** Present for a local message: `notice` says that it is not delivered or not confirmed, and why. */
  delivery?: { readonly notice: string | undefined; readonly onEdit: () => void } | undefined
}) {
  const imageBodyId = createMemo(() => props.block.imageCount ? props.block.id : undefined)
  const pictures = createMemo<HydratedOutputBlockBody | undefined>((held) => props.body ?? held)
  createEffect(on(
    imageBodyId,
    (id) => { if (id !== undefined && untrack(pictures) === undefined) props.onHydrate(id) },
  ))

  const initialOpen = () => props.disclosure.state(props.sessionId, `initial:${props.block.id}`)().open
  return (
    <div class="message">
      <Show when={props.initialMessageLabel}>{label => <button class="initial-message-row" aria-expanded={initialOpen()}
        onClick={() => props.disclosure.setOpen(props.sessionId, `initial:${props.block.id}`, !initialOpen())}>
        <span class="chevron" aria-hidden="true">{initialOpen() ? "▾" : "▸"}</span>{label()}
      </button>}</Show>
      <Show when={props.initialMessageLabel === undefined || initialOpen()}>
      <div class="block user" classList={{ pending: props.block.pending, "from-session": props.block.from !== undefined }}>
        <Show when={props.block.from}>
          {(from) => <div class="user-sender">{messageSenderLabel(from())}</div>}
        </Show>
        <Show when={props.block.from === undefined} fallback={<div class="user-text">{props.block.content}</div>}>
          <PersonText block={props.block} sessionId={props.sessionId} disclosure={props.disclosure} />
        </Show>
        <Show when={props.block.from?.personWords}>
          {(words) => (
            <div class="user-person-words">
              <div class="user-sender">{PERSON_WORDS_LABEL}</div>
              <div class="user-text">{words()}</div>
            </div>
          )}
        </Show>
        <ImageBoxes count={props.block.imageCount ?? 0} names={undefined} body={pictures()} />
        <Show when={props.delivery?.notice} fallback={<Show when={props.block.pending}><div class="user-delivery">Queued</div></Show>}>
          {(notice) => (
            <div class="user-delivery failed">
              <span class="user-delivery-cause">{notice()}</span>
              <button type="button" class="ghost-text user-delivery-edit" aria-label="Edit the message that was not delivered" onClick={() => props.delivery?.onEdit()}>Edit</button>
            </div>
          )}
        </Show>
      </div>
      </Show>
    </div>
  )
}
