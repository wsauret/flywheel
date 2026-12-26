/** The pictures of the repository's README. The page of the built site draws them, so that both show a terminal alike. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import sharp, { type OutputInfo } from "sharp"
import { HOLD_MS, rowHtml, rowsAt, type Recording } from "../../website/src/scripts/terminal.js"
import { browser } from "./browser.js"
import { runToEnd } from "./staged-account.js"
import { README_SCREENS } from "./still-scenes.js"

/** The width of a README on github.com, in CSS pixels. The pictures have twice as many pixels. */
const WIDTH = 838
const HEIGHT = 900
const CLIP = "hero"

/** The order of the frames, and the milliseconds that each one stays. The loop starts at the still frame, because some
 *  readers see only the first one. */
export function loopFromStill({ frames, still }: Recording): { frame: number; delay: number }[] {
  // GIF counts hundredths of a second. Rounding the times, not the delays, keeps the length of the clip.
  const time = (frame: number) => Math.round((frames[frame]?.[0] ?? 0) / 10) * 10
  const shown = [...frames.keys()].map((frame) => ({ frame, delay: frame === frames.length - 1 ? HOLD_MS : time(frame + 1) - time(frame) }))
  return [...shown.slice(still), ...shown.slice(0, still)]
}

/** Leaves only one terminal on the page, and waits for its fonts. */
const ISOLATE = `(async () => {
  document.body.replaceChildren(document.querySelector(".terminal.wide"));
  await Promise.all([...document.fonts].map((face) => face.load()));
})()`

const draw = (recording: Recording, frame: number) => `{
  const terminal = document.querySelector(".terminal");
  terminal.style.cssText = "--columns: ${recording.columns}; --ground: ${recording.background}";
  terminal.innerHTML = ${JSON.stringify(rowsAt(recording, frame).map((line) => `<div>${rowHtml(recording, line)}</div>`).join(""))};
}`

/** Renders the pictures from the recordings in the site. It records nothing. */
export async function renderReadmePictures(repository: string, scratchRoot: string): Promise<void> {
  const website = join(repository, "website")
  const site = join(scratchRoot, "site")
  await runToEnd(["bun", "--bun", "astro", "build", "--outDir", site], { cwd: website })
  const recordingOf = (name: string): Recording => JSON.parse(readFileSync(join(website, "public", "recordings", `${name}.json`), "utf8"))
  const clip = recordingOf(CLIP)
  const loop = loopFromStill(clip)
  const shot = (name: string | number) => join(scratchRoot, `readme-${name}.png`)

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      return new Response(Bun.file(join(site, pathname === "/" ? "index.html" : pathname)))
    },
  })
  try {
    const steps = [
      ["set", "viewport", String(WIDTH), String(HEIGHT), "2"],
      // The page then shows every picture complete and plays nothing.
      ["set", "media", "light", "reduced-motion"],
      ["open", server.url.href],
      ["eval", ISOLATE],
      ...README_SCREENS.flatMap((name) => [["eval", draw(recordingOf(`${name}-dark`), 0)], ["screenshot", "body", shot(name)]]),
      ...loop.flatMap(({ frame }) => [["eval", draw(clip, frame)], ["screenshot", "body", shot(frame)]]),
    ]
    await browser("readme", ["batch", "--bail"], JSON.stringify(steps))
  } finally {
    await server.stop(true)
    await browser("readme", ["close"])
  }

  const media = (file: string) => join(website, "public", "media", file)
  const report = (file: string, { width, height, pageHeight = height, size }: OutputInfo) => console.log(`${file}: ${width} x ${pageHeight}, ${Math.ceil(size / 1_024)} KB`)
  for (const name of README_SCREENS) report(`${name}.webp`, await sharp(shot(name)).webp({ lossless: true }).toFile(media(`${name}.webp`)))
  report(`${CLIP}.gif`, await sharp(loop.map(({ frame }) => shot(frame)), { join: { animated: true } })
    .gif({ delay: loop.map(({ delay }) => delay), loop: 0, dither: 0 }).toFile(media(`${CLIP}.gif`)))
}
