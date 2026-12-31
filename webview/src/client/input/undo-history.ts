/** Empties the browser's undo history for the page. Call it when the client,
 *  not the person, takes typed text out of a field.
 *
 *  Emptying a field from script leaves its typing in that history, and iOS
 *  then answers any shake of the phone, such as picking it up, with a prompt
 *  to undo text that was already sent. No API empties the history. WebKit
 *  empties it for the whole page when any frame goes away, so a frame comes
 *  and goes here. Focus and the open keyboard stay as they are. */
export function forgetUndoHistory(): void {
  const frame = document.createElement("iframe")
  frame.hidden = true
  document.body.append(frame)
  frame.remove()
}
