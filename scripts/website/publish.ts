import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { rowsAt, type Recording } from "../../website/src/scripts/terminal.js"
import { privateTexts } from "./private-texts.js"

export type Publish = (name: string, recording: Recording) => void

/** Fails with each private text that a screen of the recording shows. */
export function refusePrivate(name: string, screens: Iterable<string>): void {
  const found = new Set([...screens].flatMap((screen) => privateTexts(screen)))
  if (found.size > 0) throw new Error(`${name} is not written, because it shows ${[...found].join(", ")}`)
}

function* screensOf(recording: Recording): Generator<string> {
  let rows: number[] = []
  for (const index of recording.frames.keys()) {
    rows = rowsAt(recording, index, index - 1, rows)
    yield rows.map((line) => (recording.lines[line] ?? []).map(([, text]) => text).join("")).join("\n")
  }
}

/** Writes recordings into the folder of the site, except one that shows something private. */
export function publisher(repository: string): Publish {
  return (name, recording) => {
    refusePrivate(name, screensOf(recording))
    const data = JSON.stringify(recording)
    writeFileSync(join(repository, "website", "public", "recordings", `${name}.json`), data)
    console.log(`${name}: ${recording.columns} columns, ${recording.frames.length} frames, ${(recording.duration / 1_000).toFixed(1)} s, ${Math.ceil(data.length / 1_024)} KB`)
  }
}
