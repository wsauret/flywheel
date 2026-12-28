import { describe, it, expect } from "bun:test"
import type { AgentRunResult, Agent, AgentFactory, AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { forkSessionTitles, type SessionTitles } from "../../../../../src/orchestration/session/metadata/session-title.js"
import { generateSessionTitle } from "../../../../../src/orchestration/agent-runtime/session-title-generation.js"
import { makeCaptureClient } from "../context/_loop-fixtures.js"
import { testAuth as auth, titleAccounting, titleRoots } from "../../../../fixtures/session-title-fixtures.js"

describe("generateSessionTitle — immediate quick title", () => {
  function quickTitles(message: string): SessionTitles {
    const emitted: SessionTitles[] = []
    generateSessionTitle(message, (titles) => emitted.push(titles), {
      createRunner: () => {
        throw new Error("LLM path must not run without a model")
      },
      auth,
      ...titleRoots,
      accounting: titleAccounting(),
    })
    expect(emitted).toHaveLength(1)
    return emitted[0]!
  }

  it("uses at most the first 10 words", () => {
    expect(quickTitles("Why is the sky blue and not green or red today"))
      .toEqual({ full: "Why is the sky blue and not green or red", short: "Why Is" })
  })

  it("keeps all 10 words after trimming and title-cases only the short label", () => {
    expect(quickTitles("  fix API bug in the new chat tab on mac  "))
      .toEqual({ full: "fix API bug in the new chat tab on mac", short: "Fix API" })
  })

  it("keeps whole words and drops dangling punctuation on the tab", () => {
    expect(quickTitles("faster checkout page").short).toBe("Faster")
    expect(quickTitles("faster: checkout page").short).toBe("Faster")
    expect(quickTitles("Launch service now").short).toBe("Launch Service")
    expect(quickTitles("How orders work").short).toBe("How Orders")
    expect(quickTitles("How orders, payments and refunds work").short).toBe("How Orders")
    expect(quickTitles("abcdefghijklm𐐀op").short).toBe("Abcdefghijklm")
  })

  it("hard-truncates long words to compact limits without ellipsis", () => {
    expect(quickTitles("abcdefghijklmnopqrstuvwxyz abcdefghijklmnopqrstuvwxyz"))
      .toEqual({ full: "abcdefghijklmnopqrstuvwxyz abcdefghijklmnopqrs", short: "Abcdefghijklmn" })
  })
})

describe("forkSessionTitles", () => {
  it("uses a deterministic full title and a short title of whole words", () => {
    expect(forkSessionTitles({ label: "A long source session", shortLabel: "File Edits" })).toEqual({
      full: "Fork of A long source session",
      short: "Fork: File",
    })
    expect(forkSessionTitles({ label: "Fallback source" })).toEqual({
      full: "Fork of Fallback source",
      short: "Fork: Fallback",
    })
    // Only a first word longer than the room is cut.
    expect(forkSessionTitles({ label: "Investigation", shortLabel: "Investigation" }).short).toBe("Fork: Investig")
  })

  it("keeps a nested fork distinct from its source tab", () => {
    const source = { label: "Fork of Fork of Source", shortLabel: "Fork: Fork: Fo" }
    const fork = forkSessionTitles(source)

    expect(fork.short).toStartWith("Fork:")
    expect(fork.short).not.toBe(source.shortLabel)
  })
})

describe("generateSessionTitle — LLM model selection", () => {
  it("does not fall back after the assigned title model fails", async () => {
    const receivedOptions: AgentOptions[] = []
    const createRunner: AgentFactory = (options: AgentOptions): Agent => {
      receivedOptions.push(options)
      return {
        done: Promise.resolve<AgentRunResult>({ servedRequests: 0, durationMs: 0, terminal: { kind: "context_overflow" } }),
        send() {},
        abort() {},
      }
    }

    const titles: SessionTitles[] = []
    generateSessionTitle(
      "keep the quick title when the assigned model fails",
      (title) => titles.push(title),
      { createRunner, auth, ...titleRoots, accounting: titleAccounting(), model: "gpt-6-luna", effort: "low", providerOptions: { openai: { service_tier: "priority" } } },
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    expect(receivedOptions.map((options) => options.model)).toEqual(["gpt-6-luna"])
    expect(titles).toHaveLength(1)
  })

  it("uses the lazily resolved title role for a real runner's first message", async () => {
    const { client } = makeCaptureClient([
      { events: [
        { kind: "text_delta", text: "TITLE: Generated Title\nSHORT: Generated", blockKey: "text" },
        { kind: "done", stopReason: "end_turn" },
      ] },
    ])
    const received: AgentOptions[] = []
    const createRunner: AgentFactory = (options) => {
      received.push(options)
      return newTestRunner(options, async () => client)
    }
    const title = await new Promise<SessionTitles>((resolve) => {
      let emissions = 0
      generateSessionTitle(
        "fix real title runner completion",
        (titles) => { if (++emissions === 2) resolve(titles) },
        async () => ({ createRunner, auth, ...titleRoots, accounting: titleAccounting(), model: "gpt-5-mini", effort: "high", providerOptions: { openai: { service_tier: "priority" } } }),
      )
    })

    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ model: "gpt-5-mini", effort: "high", providerOptions: { openai: { service_tier: "priority" } } })
    expect(title).toEqual({ full: "Generated Title", short: "Generated" })
  })

  it("skips the LLM path entirely without a session model", async () => {
    const titles: SessionTitles[] = []
    let started = false
    generateSessionTitle(
      "refactor",
      (title) => titles.push(title),
      {
        createRunner: () => {
          started = true
          throw new Error("LLM path must not run without a model")
        },
        auth,
        ...titleRoots,
        accounting: titleAccounting(),
      },
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(started).toBe(false)
    expect(titles).toEqual([{ full: "refactor", short: "Refactor" }])
  })
})
