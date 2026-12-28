/** The one run with real models: agents review a branch, and more agents try to refute what they found.
 *
 *  `recordTake` drives and films it. `publishTake` turns a take into page data and can run again on the same take. */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import sharp from "sharp"
import { openTuiUatWeb, startTuiUat, stopTuiUat, type TuiUatOptions, type TuiUatSandbox } from "../uat/harness.js"
import type { TmuxApp } from "../uat/tmux-driver.js"
import { browser } from "./browser.js"
import { closeFirstRunTips, press, startClient, type } from "./client.js"
import { refusePrivate, type Publish } from "./publish.js"
import { fastForward, plainText, toRecording, type Beat, type Frame } from "./recording.js"
import { writeProject } from "./staged-account.js"
import { atPrompt } from "./terminals.js"

const REQUEST = "Review this branch before I merge it, as a workflow. One reviewer per changed file, named after the file, lists the two or three things that look most suspicious. Then one agent per finding tries to refute it, and a last agent writes the report."

const WIDE = { columns: 110, rows: 30 }
const NARROW = { columns: 58, rows: 34 }
/** The agents run on the Mac of the person who records. The harness keeps their shells away from its desktop, and this
 *  setting takes away the tool that controls apps. It also turns off notifications, because a real account can raise one
 *  about its subscriptions at any time, which would cover a part of a clip. */
const CONFIG = `disabled_modules = ["computer-use", "project-notifications"]

[notifications]
desktop = false
`
const RUN_LIMIT_MS = 40 * 60_000
const FILM_INTERVAL_MS = 125

/** What the card shows, in the chat and when it is open. A phase row starts at the border, and the rows of its agents
 *  hang on a line below it. The count of running agents stands above the phases in the chat, and below them in the open
 *  card, where a phone cuts it off. */
const CARD_IN_CHAT = /⚙ [^\n]*↗ Open[^\n]*\n[^\n]*╭[^\n]*\n[^\n]*▰/
const CARD_OPEN = /esc back/
/** The first line of the card in the chat, which has its name and the button that opens it. */
const CARD_HEAD = /⚙ [^\n]*↗ Open/
const PHASE_DONE = /│ +>? *✓ /
const SECOND_PHASE_DONE = /│ +>? *✓ [^\n]*\n[^\n]*│ +✓ /
const ALL_AT_WORK_IN_CHAT = /· (\d+) running[^\n]*\n(?:[^\n]*✓ [^\n]*\n)?[^\n]*● [^\n]*\b0\/\1\b/
const ALL_AT_WORK = /● [^\n]*\b0\/(\d+)\b[\s\S]*· \1 running/
const FIRST_CHECK_DONE = /✓ [^\n]*\n[^\n]*● [^\n]*\b[1-9]\d*\/\d+/
/** The count of the whole run, not that of a row that stands for several agents, or the one agent below its phase. */
const ONE_LEFT = /\d+\/\d+(?: done)? · 1 running|│ +● [^\n]*(?:\n[^\n]*[├└] ✓ [^\n]*)*\n[^\n]*[├└] ● [^\n]*(?:\n[^\n]*[├└] ✓ [^\n]*)*\n[^\n]*│ +○ /
/** Not the counter, which is also full for a moment between two phases. */
const RUN_DONE = /⚙ [^\n]*Completed/
const running = (pane: string) => Number(/(\d+) running/.exec(pane)?.[1] ?? 0)

interface Clip {
  readonly view: string
  readonly name: string
  /** The first screen of the clip, when it is not the first of the film. */
  readonly from?: RegExp
  readonly beats: readonly Beat[]
  readonly still: RegExp
}

/** The verdicts of the second group of agents, and the end of the run. The clip stops at the completed card. */
const VERDICTS_AND_END: readonly Beat[] = [
  { until: ONE_LEFT, seconds: 3 },
  { until: SECOND_PHASE_DONE, seconds: 0.5 },
  { until: RUN_DONE, seconds: 1 },
]

const RETURN: Pick<Clip, "from" | "beats" | "still"> = {
  from: CARD_IN_CHAT,
  beats: [
    { until: /shop \$ *\n*$/, seconds: 2.5 },
    { until: /shop \$ f/, seconds: 1.5 },
    { until: /ctrl\+e rename/, seconds: 1.5 },
    { until: CARD_IN_CHAT, seconds: 1.5 },
    ...VERDICTS_AND_END,
  ],
  still: ALL_AT_WORK_IN_CHAT,
}

/** Most of the time goes to the two groups of agents: all start, work, and finish one by one. */
const CLIPS: readonly Clip[] = [
  {
    view: "wide", name: "hero",
    beats: [
      { until: /┃ Review this branch/, seconds: 1.5 },
      { until: CARD_OPEN, seconds: 1 },
      { until: ALL_AT_WORK, seconds: 1 },
      { until: PHASE_DONE, seconds: 2.5 },
      { until: ALL_AT_WORK, seconds: 1.5 },
      { until: FIRST_CHECK_DONE, seconds: 1.5 },
      ...VERDICTS_AND_END,
    ],
    still: ALL_AT_WORK,
  },
  {
    // At phone width only the card in the chat shows what each agent does, so the card opens after the first group has worked a while.
    view: "narrow", name: "hero-narrow",
    beats: [
      { until: ALL_AT_WORK_IN_CHAT, seconds: 1 },
      { until: CARD_OPEN, seconds: 4 },
      { until: PHASE_DONE, seconds: 1.5 },
      { until: FIRST_CHECK_DONE, seconds: 1.5 },
      ...VERDICTS_AND_END,
    ],
    still: ALL_AT_WORK_IN_CHAT,
  },
  { view: "return", name: "return", ...RETURN },
  { view: "return-narrow", name: "return-narrow", ...RETURN },
]

const FILM_SUFFIX = ".frames.jsonl"

const BROWSERS = [
  { size: "desk", viewport: ["1440", "900"], image: "web", quality: 80 },
  { size: "phone", viewport: ["390", "844"], image: "phone", quality: 80 },
] as const

/** Writes each screen of a terminal that differs from the one before it, until it stops. */
class Film {
  readonly #ended = new AbortController()
  readonly #filming: Promise<void>

  constructor(client: TmuxApp, file: string) {
    this.#filming = this.#run(client, file)
    // `stop` reports a failure. Until then it must not end the process, which still has a sandbox to remove.
    this.#filming.catch(() => {})
  }

  async #run(client: TmuxApp, file: string): Promise<void> {
    writeFileSync(file, "")
    const began = performance.now()
    let last = ""
    while (!this.#ended.signal.aborted) {
      const pane = client.captureStyled()
      if (pane !== last) appendFileSync(file, `${JSON.stringify({ t: Math.round(performance.now() - began), pane })}\n`)
      last = pane
      await Bun.sleep(FILM_INTERVAL_MS)
    }
  }

  stop(): Promise<void> {
    this.#ended.abort()
    return this.#filming
  }
}

async function openBrowsers({ root }: TuiUatSandbox): Promise<void> {
  await Promise.all(BROWSERS.map(async ({ size, viewport }) => {
    await browser(size, ["set", "viewport", ...viewport, "2"])
    await browser(size, ["open", await openTuiUatWeb(root)])
    // The hub lists its projects after its first paint.
    await browser(size, ["wait", "--fn", "[...document.links].some((link) => (link.ariaLabel ?? link.textContent).includes('Open shop'))"])
    await browser(size, ["find", "role", "link", "click", "--name", "Open shop"])
    await browser(size, ["wait", "--url", "**/session/*"])
  }))
}

async function photographBrowsers(take: string): Promise<void> {
  await Promise.all(BROWSERS.map(async ({ size }) => {
    await browser(size, ["eval", `document.querySelector(".workflow-card")?.closest(".block")?.scrollIntoView({ block: "nearest" })`])
    await Bun.sleep(500)
    await browser(size, ["screenshot", join(take, `web-${size}.png`)])
    refusePrivate(`the ${size} picture`, [await browser(size, ["get", "text", "body"])])
  }))
}

/** Opens the list of chats and then the chat that works, which the list puts first. */
async function returnToWorkingChat(client: TmuxApp): Promise<void> {
  await press(client, "C-s")
  await client.pollPane("the working chat in the list", (pane) => /Working[^\n]*\n[^\n]*>[ •][^\s] (?!New session)\S/.test(pane), 30_000)
  await Bun.sleep(1_200)
  await press(client, "Enter")
  await client.pollPane("the chat", (pane) => !pane.includes("ctrl+e rename"), 15_000)
}

/** Scrolls up to the card of the run, because the main agent can write on below it while the others work. */
async function scrollToCard(client: TmuxApp): Promise<void> {
  for (let turns = 0; turns < 200 && !CARD_HEAD.test(client.capture()); turns++) {
    client.mouse("wheel-up", 20, 10)
    await Bun.sleep(120)
  }
  await client.pollPane("the card of the run", (pane) => CARD_HEAD.test(pane), 1_000)
}

/** Clicks until the card is open: new lines in the chat can move the button away between the look and the click. */
async function openCard(client: TmuxApp): Promise<void> {
  for (let tries = 0; tries < 10 && !CARD_OPEN.test(client.capture()); tries++) {
    await scrollToCard(client)
    client.clickText("↗ Open", true)
    for (let waits = 0; waits < 20 && !CARD_OPEN.test(client.capture()); waits++) await Bun.sleep(100)
  }
  await client.pollPane("the opened card", (pane) => CARD_OPEN.test(pane), 1_000)
}

/** Films one run in four terminals and photographs two browsers, into the folder `take`. It refuses a folder that holds
 *  the films of another run, before it spends anything. */
export async function recordTake(take: string, stage: Omit<TuiUatOptions, "config">, request = REQUEST): Promise<void> {
  mkdirSync(take, { recursive: true })
  if (readdirSync(take).some((name) => name.endsWith(FILM_SUFFIX))) throw new Error(`${take} already holds a take. Name another folder for a new run, or leave out the auth profile to write the files again from this take.`)
  const app = await startTuiUat({
    ...stage,
    config: CONFIG,
    // The account service of an isolated home leaves with its last client, unless this says that it stays as the installed one does.
    nonSecretEnv: { ...stage.nonSecretEnv, COLORTERM: "truecolor", FLYWHEEL_INTERNAL_RESIDENT_SERVICE: "1" },
    prepareAccount: async (sandbox) => {
      await stage.prepareAccount?.(sandbox)
      await writeProject(join(sandbox.home, "code", "shop"), "discount-codes")
    },
  })
  const films: Film[] = []
  try {
    const open = (window: string, size: typeof WIDE) => app.openShell({ window, ...size, workDir: join(app.sandbox.home, "code", "shop") })
    const wide = open("wide", WIDE)
    const narrow = open("narrow", NARROW)
    const back = open("return", WIDE)
    const backNarrow = open("return-narrow", NARROW)

    await startClient(narrow)
    await closeFirstRunTips(narrow)

    films.push(new Film(wide, join(take, `wide${FILM_SUFFIX}`)))
    await Bun.sleep(900)
    await startClient(wide)
    await type(wide, request)
    await press(wide, "Enter")
    const openOthers = async () => {
      await Bun.sleep(4_000)
      await returnToWorkingChat(narrow)
      for (const client of [back, backNarrow]) {
        await startClient(client)
        await returnToWorkingChat(client)
      }
      films.push(new Film(narrow, join(take, `narrow${FILM_SUFFIX}`)), new Film(back, join(take, `return${FILM_SUFFIX}`)), new Film(backNarrow, join(take, `return-narrow${FILM_SUFFIX}`)))
      await openBrowsers(app.sandbox)
    }
    // The card opens as soon as it shows, before anything that the main agent writes can push it out of view.
    const openFirstCard = async () => {
      await wide.pollPane("the card of the run", (pane) => CARD_HEAD.test(pane), RUN_LIMIT_MS)
      await openCard(wide)
    }
    await Promise.all([openOthers(), openFirstCard()])

    await wide.pollPane("the reviewers at work", (pane) => running(pane) >= 3, RUN_LIMIT_MS)
    await Bun.sleep(20_000)
    await openCard(narrow)
    for (const client of [back, backNarrow]) {
      client.sendKeys("C-c")
      await client.pollPane("the shell after the quit", atPrompt, 15_000)
    }
    await wide.pollPane("the next phase at work", (pane) => PHASE_DONE.test(pane) && running(pane) >= 3, RUN_LIMIT_MS)
    await Bun.sleep(8_000)
    await photographBrowsers(take)
    for (const client of [back, backNarrow]) {
      await startClient(client)
      await returnToWorkingChat(client)
      await scrollToCard(client)
    }
    // The films stop before the last answer of the chat, which nobody has read yet.
    await wide.pollPane("the end of the run", (pane) => RUN_DONE.test(pane), RUN_LIMIT_MS)
    await Bun.sleep(1_000)
    await Promise.all(films.map((each) => each.stop()))
  } finally {
    await Promise.allSettled(films.map((each) => each.stop()))
    await Promise.allSettled(BROWSERS.map(({ size }) => browser(size, ["close"])))
    await stopTuiUat(app.sandbox.root)
  }
}

function readFilm(file: string): Frame[] {
  return readFileSync(file, "utf8").trim().split("\n").flatMap((line): Frame[] => {
    const entry: Partial<Frame> = JSON.parse(line)
    return entry.t === undefined || entry.pane === undefined ? [] : [{ t: entry.t, pane: entry.pane }]
  })
}

/** Turns the films of a take into the clips of the page, and its browser pictures into images. */
export async function publishTake(take: string, repository: string, publish: Publish): Promise<void> {
  for (const { view, name, from, beats, still } of CLIPS) {
    const frames = readFilm(join(take, `${view}${FILM_SUFFIX}`))
    const first = from === undefined ? 0 : frames.findIndex(({ pane }) => from.test(plainText(pane)))
    if (first < 0) throw new Error(`the film ${view} never shows ${from}`)
    publish(name, toRecording(fastForward(frames.slice(first), beats), { still }))
  }
  for (const { size, image, quality } of BROWSERS) {
    await sharp(join(take, `web-${size}.png`)).webp({ quality }).toFile(join(repository, "website", "public", "media", `${image}.webp`))
  }
}
