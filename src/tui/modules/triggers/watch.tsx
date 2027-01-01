/** @jsxImportSource @opentui/solid */

import type { TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, on, onMount, Show } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { triggersDomain } from "../../../protocol/modules/triggers.js"
import { Button } from "../../components/controls/button.js"
import { MODAL_FRAME_WIDTHS } from "../../components/modal/modal-copy.js"
import { ModalFrame } from "../../components/modal/modal-frame.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import { useTheme } from "../../context/theme.js"
import { NATIVE_TEXT_ENTRY_KEY_BINDINGS } from "../../terminal/keymap/text-entry.js"
import { BOLD } from "../../terminal/text-attributes.js"
import type { TuiAgentsHost } from "../../tui-module.js"

/** Opens one live watch over Agents. Its editor owns the draft until save or cancel. */
export function openWatch(host: TuiAgentsHost, id: string): void {
  const current = () => host.read(triggersDomain)?.find(row => row.id === id)
  if (!current()) return
  const [mode, setMode] = createSignal<"view" | "edit" | "stop">("view")
  const [busy, setBusy] = createSignal(false)
  const scroll = createModalScrollController()
  let editor: TextareaRenderable | undefined
  const close = (): void => { handle.close() }
  const back = () => { if (mode() === "view") close(); else setMode("view") }
  const toggle = (): "resume" | "pause" => current()?.paused ? "resume" : "pause"
  const ready = () => host.available() && !busy()
  async function send(action: "pause" | "resume" | "edit" | "stop"): Promise<void> {
    if (!ready() || !current()) return
    const instructions = action === "edit" ? editor?.plainText : undefined
    if (action === "edit" && !instructions?.trim()) {
      host.showToast({ message: "Enter instructions for the watch.", variant: "error" })
      return
    }
    setBusy(true)
    try {
      const result = await host.client.dispatch(instructions === undefined
        ? { type: "triggers.control", id, action }
        : { type: "triggers.control", id, action, instructions })
      if (!result.ok) throw new Error(result.error)
      if (!handle.isOpen()) return
      if (action === "stop") close()
      else setMode("view")
    } catch (error) {
      host.showToast({ message: errorMessage(error), variant: "error" })
    } finally {
      setBusy(false)
    }
  }
  function Editor() {
    const context = useTheme()
    const { theme } = context
    const initial = current()?.instructions
    const { listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.background, { reservedRows: 11 })
    onMount(() => editor?.gotoBufferEnd())
    return <textarea ref={(input: TextareaRenderable) => { editor = input }} initialValue={initial}
      keyBindings={NATIVE_TEXT_ENTRY_KEY_BINDINGS} focused={!busy()} height={Math.min(8, listMaxHeight())} wrapMode="word"
      textColor={theme.text} focusedTextColor={theme.text} cursorColor={context.cursorColor} backgroundColor={theme.backgroundElement}
      focusedBackgroundColor={theme.backgroundElement} selectionBg={theme.selectionBackground} selectionFg={theme.selectionForeground}
      selectionOccupancy="boundary" onSubmit={() => { void send("edit") }} />
  }
  function Detail() {
    const { theme } = useTheme()
    const { modalWidth, listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.background, { reservedRows: 12 })
    const watch = createMemo(current)
    const nextCheck = () => {
      const at = watch()?.nextAt
      return at == null ? undefined : new Date(at).toLocaleString()
    }
    createEffect(on(watch, row => { if (!row) close() }))
    return <ModalFrame title={mode() === "edit" ? "Edit instructions" : "Watching"} width={modalWidth()} onClose={close} gap={1} busy={busy() ? "Saving..." : undefined}>
      <Show when={watch()}>{row => <>
        <Show when={mode() !== "edit"} fallback={<Editor />}>
          <scrollbox ref={scroll.attach} maxHeight={listMaxHeight()} scrollbarOptions={{ visible: false }}>
            <box flexDirection="column" flexShrink={0}>
              <text fg={theme.text} attributes={BOLD} wrapMode="word">{row().title}</text>
              <text fg={theme.textMuted} wrapMode="word">{`${row().status} · ${row().rule}`}</text>
              <text fg={theme.text} wrapMode="word">{`Owner: ${host.sessionTitle(row().ownerId)}`}</text>
              <Show when={row().targetId !== row().ownerId}><text fg={theme.text} wrapMode="word">{`Agent: ${host.sessionTitle(row().targetId)}`}</text></Show>
              <text fg={theme.textMuted} wrapMode="word">{`Last event: ${row().lastEvent ?? "None"}`}</text>
              <Show when={nextCheck()}>{at => <text fg={theme.textMuted}>{`Next check: ${at()}`}</text>}</Show>
              <text fg={theme.textMuted} paddingTop={1}>Instructions</text>
              <text fg={theme.text} wrapMode="word">{row().instructions}</text>
            </box>
          </scrollbox>
        </Show>
        <box flexDirection="row" flexWrap="wrap" gap={1}>
          <Show when={mode() === "view"} fallback={<>
            <Button label={mode() === "edit" ? "Save" : "Confirm stop"} hotkey="enter" disabled={!ready()} onPress={() => { void send(mode() === "edit" ? "edit" : "stop") }} />
            <Button label="Cancel" hotkey="esc" muted disabled={busy()} onPress={back} />
          </>}>
            <Button label={row().paused ? "Resume" : "Pause"} hotkey={row().paused ? "r" : "p"} disabled={!ready()} onPress={() => { void send(toggle()) }} />
            <Button label="Edit" hotkey="e" disabled={!ready()} onPress={() => setMode("edit")} />
            <Button label="Stop" hotkey="x" disabled={!ready()} onPress={() => setMode("stop")} />
          </Show>
        </box>
      </>}</Show>
    </ModalFrame>
  }
  const handle = host.modal.push(Detail, {
    onClose: scroll.detach,
    onPaste(text, event) {
      if (mode() !== "edit" || busy()) return
      if (event) editor?.handlePaste(event)
      else editor?.insertText(text)
    },
    onKey(event) {
      const key = event.name
      if (key === "escape") { event.preventDefault?.(); if (!busy()) back(); return }
      if (mode() === "edit" && !busy()) return
      event.preventDefault?.()
      if (key === "down" || key === "up") scroll.scrollBy(key === "up" ? -1 : 1)
      if (key === "pageup" || key === "pagedown") scroll.pageBy(key === "pageup" ? -1 : 1)
      if (!ready() || event.ctrl || event.meta || event.super) return
      if (mode() === "stop") {
        if (key === "return" || key === "enter") void send("stop")
      } else if (key === "e") setMode("edit")
      else if (key === "x") setMode("stop")
      else if (key === (toggle() === "pause" ? "p" : "r")) void send(toggle())
    },
  })
}
