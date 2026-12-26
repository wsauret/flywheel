import { displayWidth } from "../../terminal/text.js"

/** A setting's scope mark as it follows a name (PI-INTERACTION-199), or "" for a setting that applies to every project. */
export function scopeMarkText(mark: string | undefined): string {
  return mark === undefined ? "" : ` · ${mark}`
}

/** The scope mark when it fits whole in `room` columns, else "": a cut mark
 *  reads as a different word, so it shows whole or not at all. */
export function fittedScopeMark(mark: string | undefined, room: number): string {
  const text = scopeMarkText(mark)
  return displayWidth(text) <= room ? text : ""
}
