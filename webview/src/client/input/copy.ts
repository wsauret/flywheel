/** Copying text to the clipboard. The clipboard is the browser's, which can
 *  refuse a write. A button says "Copied" for a moment, or nothing changes
 *  when the browser refused; a command reports the outcome in words. */

const COPIED_MS = 1_500

/** Writes `text` to the clipboard and answers whether the browser took it.
 *  Call it in the turn of the tap that asked for the copy. Text that is still
 *  being read goes to the browser as a promise, because Safari refuses a write
 *  that starts after a wait. Text that resolves to undefined copies nothing. */
export async function copyText(text: string | Promise<string | undefined>): Promise<boolean> {
  try {
    if (typeof text === "string") await navigator.clipboard.writeText(text)
    else await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then(plainText) })])
    return true
  } catch {
    const ready = await text
    return ready !== undefined && copyBySelection(ready)
  }
}

function plainText(text: string | undefined): Blob {
  if (text === undefined) throw new Error("There is no text to copy")
  return new Blob([text], { type: "text/plain" })
}

/** The older route, for a host that withholds the clipboard API from a page
 *  but still honours a copy of a selection made inside a user gesture. */
function copyBySelection(text: string): boolean {
  const field = document.createElement("textarea")
  field.value = text
  field.setAttribute("readonly", "")
  field.style.position = "fixed"
  field.style.opacity = "0"
  document.body.append(field)
  field.select()
  try {
    // Deprecated in the platform, yet the only copy some embedders allow.
    return document.execCommand("copy")
  } catch {
    return false
  } finally {
    field.remove()
  }
}

/** Runs the copy and shows its outcome on the button that asked for it. */
export async function copyFrom(button: HTMLElement, text: string): Promise<void> {
  if (!await copyText(text)) return
  const label = button.textContent
  button.textContent = "Copied"
  button.dataset.copied = ""
  setTimeout(() => {
    button.textContent = label
    delete button.dataset.copied
  }, COPIED_MS)
}
