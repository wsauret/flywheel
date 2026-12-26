import { describe, expect, it } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { recordTake } from "../../../../scripts/website/live-scene.js"
import { loopFromStill } from "../../../../scripts/website/readme-pictures.js"
import { captureLines, fastForward, toRecording, type Frame } from "../../../../scripts/website/recording.js"
import { privateTexts } from "../../../../scripts/website/private-texts.js"
import { rowHtml, rowsAt, type Recording } from "../../../../website/src/scripts/terminal.js"
import { temporaryDirectories } from "../../../helpers/directories.js"

const GROUND = "\u001b[48;2;255;253;245m"
const shown = (recording: Recording, frame: number) =>
  rowsAt(recording, frame).map((line) => (recording.lines[line] ?? []).map(([, text]) => text).join(""))

describe("a capture as page data", () => {
  it("keeps each color and weight, and leaves out the ground that the page paints", () => {
    const recording = toRecording([{ t: 0, pane: `${GROUND}\u001b[38;2;1;2;3mplain \u001b[1;48;2;9;9;9mbold\u001b[0m${GROUND}      \n${GROUND}          \n` }])
    expect(recording.background).toBe("#fffdf5")
    expect(rowHtml(recording, rowsAt(recording, 0)[0] ?? -1)).toBe(
      '<span style="color:#010203">plain </span><span style="color:#010203;background:#090909;font-weight:700">bold</span><span style="">      </span>',
    )
  })

  it("gives text in the color of the terminal the most common color of the other text, so that it never takes the ink of the page", () => {
    const recording = toRecording([{ t: 0, pane: "$ ls" }, { t: 100, pane: `${GROUND}\u001b[38;2;7;7;7mmost text \u001b[38;2;1;2;3mless` }])
    expect(rowHtml(recording, rowsAt(recording, 0)[0] ?? -1)).toBe('<span style="color:#070707">$ ls</span>')
  })

  it("swaps the colors of an inverse cell, whose ground is that of the screen", () => {
    const recording = toRecording([{ t: 0, pane: `${GROUND}\u001b[38;2;1;2;3mtext \u001b[7mS\u001b[27mearch` }])
    expect(rowHtml(recording, 0)).toContain('<span style="color:#fffdf5;background:#010203">S</span>')
  })

  it("refuses an escape that it cannot draw", () => {
    expect(() => toRecording([{ t: 0, pane: "\u001b[5mblink" }])).toThrow("SGR 5")
  })

  it("stores for each frame only the rows that changed, and folds them back to each screen", () => {
    const recording = toRecording([{ t: 0, pane: "a\nb" }, { t: 100, pane: "a\nc" }, { t: 200, pane: "a\nb" }])
    expect(recording.frames.map(([, changes]) => changes.length)).toEqual([4, 2, 2])
    expect([0, 1, 2].map((frame) => shown(recording, frame))).toEqual([["a", "b"], ["a", "c"], ["a", "b"]])
  })

  it("leaves out the empty rows around a cut, and at each side its own number of columns", () => {
    const cut = captureLines("\n  top  \n\n  one  \n\nend", { from: "top", before: "end", sides: { left: 2, right: 1 } })
    expect(cut.map((runs) => runs.map(({ text }) => text).join(""))).toEqual(["top ", "", "one "])
  })

  it("cuts the inside of the dialog that has the heading, between two of its rows, in display cells", () => {
    const pane = [
      "中 ╭──────────╮ x",
      "中 │  Usage   │ x",
      "中 │  one     │ x",
      "中 │  two     │ x",
      "中 ╰──────────╯ x",
    ].join("\n")
    const cut = captureLines(pane, { dialog: "Usage", before: "two" })
    expect(cut.map((runs) => runs.map(({ text }) => text).join(""))).toEqual([" Usage   ", " one     "])
    expect(() => captureLines(pane, { dialog: "Models" })).toThrow("Models")
  })
})

describe("fast forward", () => {
  const run: Frame[] = [
    { t: 0, pane: "$ " },
    { t: 1_000, pane: "⠋ 0/2 done 1s" },
    ...Array.from({ length: 600 }, (_, tick) => ({ t: 2_000 + tick * 1_000, pane: `⠙ 0/2 done ${tick + 2}s` })),
    { t: 602_000, pane: "⠙ one ready · 1/2 done 10m 02s" },
    { t: 604_000, pane: "all ready · 2/2 done" },
    { t: 606_000, pane: "a flash" },
    { t: 606_050, pane: "the end" },
  ]

  it("gives each beat its seconds, and spends almost none of them on a wait where only counters move", () => {
    const played = fastForward(run, [{ until: /0\/2/, seconds: 1.5 }, { until: /the end/, seconds: 4 }])
    const at = (text: string) => played.find(({ pane }) => pane.includes(text))?.t
    expect(at("0/2")).toBe(1_500)
    expect(at("the end")).toBeWithin(5_400, 5_501)
    expect(at("one ready")).toBeLessThan(4_500)
    expect(at("all ready")).toBeGreaterThan(at("one ready") ?? Infinity)
  })

  it("shows no screen for less time than a person can see", () => {
    const times = fastForward(run, [{ until: /the end/, seconds: 4 }]).map(({ t }) => t)
    expect(Math.min(...times.slice(1).map((t, index) => t - (times[index] ?? 0)))).toBeGreaterThanOrEqual(100)
  })

  it("fails when the recording never reaches the end of a beat", () => {
    expect(() => fastForward(run, [{ until: /never/, seconds: 1 }])).toThrow("never")
  })
})

describe("the animated picture of a clip", () => {
  it("starts at the still frame, rests on the last one, and lasts as long as the clip and its rest", () => {
    const recording = toRecording([{ t: 0, pane: "$ " }, { t: 104, pane: "at work" }, { t: 208, pane: "more" }, { t: 312, pane: "done" }], { still: /at work/ })
    expect(loopFromStill(recording)).toEqual([{ frame: 1, delay: 110 }, { frame: 2, delay: 100 }, { frame: 3, delay: 3_500 }, { frame: 0, delay: 100 }])
  })
})

describe("private texts", () => {
  const machine = { user: "jo", home: "/Users/jo", host: "jos-laptop.local" }

  it.each([
    ["the user name", "signed in as jo"],
    ["the home path, also across a line break of the screen", "│ read /Us │\n│ ers/jo/x  │"],
    ["the user name across a line break, at the end of its text", "│ signed in as j │\n│ o              │\n│ Personal       │"],
    ["the host name", "ssh jos-laptop"],
    ["the host name across a line break of a tool row", "┃ ├ ssh jos-\n┃ │ laptop now"],
    ["a sandbox path", "cd /tmp/tui-uat-Ab12"],
    ["a real address", "mail jane@company.com"],
    ["a real address across a line break", "│ mail jane@comp │\n│ any.com now    │"],
    ["a real address whose line break follows a dot", "mail jane@company.\ncom now"],
    ["a real address that starts as an allowed one", "mail jane@example.com.au"],
    ["a pairing link", "open https://remote.flywl.sh/#p=abc"],
  ])("finds %s", (_name, screen) => {
    expect(privateTexts(screen, machine)).not.toEqual([])
  })

  it.each([
    ["an invented account and ordinary words", "robin@example.com joined the major job"],
    ["an invented account above another word", "│ robin@example.com │\n│ Personal          │"],
    ["an invented account at the end of a sentence", "Mail robin@example.com.\nThen wait."],
    ["an invented account across a line break", "│ robin@exam │\n│ ple.com    │"],
  ])("accepts %s", (_name, screen) => {
    expect(privateTexts(screen, machine)).toEqual([])
  })
})

describe("a live run", () => {
  const temporaryDirectory = temporaryDirectories()

  it("refuses a folder that holds a take, and leaves its films alone", async () => {
    const take = temporaryDirectory("take-")
    const film = join(take, "return.frames.jsonl")
    writeFileSync(film, "a paid film")
    await expect(recordTake(take, { scratchRoot: "/scratch/none", sourceProjectRoot: "/scratch/none" })).rejects.toThrow("already holds a take")
    expect(readFileSync(film, "utf8")).toBe("a paid film")
  })
})
