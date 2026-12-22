import { afterAll, describe, expect, test } from "bun:test"

import { SERVE_EXIT } from "../../../src/cli/account-service/serve-contract.js"
import { declinedByPausedProject } from "../../../src/protocol/client/runtime/connection-failures.js"
import type { RuntimeClient } from "../../../src/protocol/runtime/app-service-types.js"
import { joinIsolatedAccountService } from "./_account-service.js"
import { answerChoice, createReplacementHarness, launchWorkflow, openChat, sessionRow, sessionStatus, startHeldChat, systemRows, until } from "./_replacement-harness.js"
import { TASKS, type TaskKey } from "./_replacement-provider.js"

// The edges of a planned replacement. A test holds one back by locking one
// project's store: an admitted call there cannot return, so the replacement
// waits, or that project's stop cannot save its turn, so the stop waits.
const harness = createReplacementHarness("replacement-edges")
const { tmp, userDataRoot, provider, makeProject, setInstalledBuild, requestCutover, serviceListening, stopAccountService, startSuccessor, owedWork, conversationEntryIds, executorOf, lockStore, handoverSessions, entriesCarrying } = harness

afterAll(async () => {
  await harness.dispose()
}, 60_000)

/** Runs `act` while a replacement is requested and waits for a call that
 *  `client` had admitted in `projectRoot`, then lets the replacement drain. */
async function whileReplacementWaits(projectRoot: string, client: RuntimeClient, act: () => Promise<void>): Promise<void> {
  // The first chat creates the store.
  expect(await client.dispatch({ type: "chat.open" })).toMatchObject({ ok: true })
  const release = lockStore(projectRoot)
  let call: Promise<unknown>
  try {
    call = client.dispatch({ type: "chat.open" })
    setInstalledBuild(`build-${crypto.randomUUID()}`, "1.0.0")
    expect(await requestCutover()).toBe("busy")
    await act()
  } finally {
    release()
  }
  expect(await call).toMatchObject({ ok: true })
  await until("service withdrawn", serviceListening, (listening) => !listening)
  expect(await joinIsolatedAccountService(userDataRoot)).toBe(SERVE_EXIT.restart)
}

/** The replacement finishes: the cutover answer arrives, the service
 *  withdraws, and it exits with the code that restarts it. */
async function retired(answer: Promise<"busy" | "retiring">): Promise<void> {
  expect(await answer).toBe("retiring")
  await until("service withdrawn", serviceListening, (listening) => !listening)
  expect(await joinIsolatedAccountService(userDataRoot)).toBe(SERVE_EXIT.restart)
}

async function continuedOnce(keys: readonly TaskKey[]): Promise<void> {
  await until("interrupted sessions continued", async () => keys.map((key) => provider.trace(key).continued), (counts) => counts.every((count) => count === 1))
  for (const key of keys) expect(provider.trace(key).crashRecorded).toBe(0)
}

test("executor loss without a client continues only the running chat and preserves the open question, closed chat and idle chat", async () => {
  const project = makeProject("executor-loss")
  const first = await harness.attach(project)
  let chat: string
  let closed: string
  let ask: string
  let executor: number
  try {
    const idle = await openChat(first.client, "idle")
    await until("idle reply received", async () => provider.trace("idle").requests, (count) => count === 1)
    await until("chat at rest", () => sessionStatus(first.client, idle), (status) => status?.activity === "idle")
    expect((await sessionRow(first.client, idle)).lifecycleState).toBe("active")
    closed = await startHeldChat(first.client, provider, "first")
    expect(await first.client.dispatch({ type: "session.close", sessionId: closed })).toMatchObject({ ok: true })
    await until("chat closed", () => sessionRow(first.client, closed), (row) => row.lifecycleState === "inactive")
    ask = await openChat(first.client, "ask")
    await until("open question", async () => (await first.client.query({ type: "questionSnapshot", sessionIds: [ask] })).views[0]?.view, (view) => !!view)
    chat = await startHeldChat(first.client, provider, "chat")
    executor = await executorOf(project)
  } finally {
    await first.dispose()
  }
  const service = harness.serviceIdentity()
  if (!service) throw new Error("the account service exited before the executor")
  process.kill(executor, "SIGKILL")
  await until("executor recovered without a client", async () => provider.trace("chat").requests, (count) => count === 2)
  expect(harness.serviceIdentity()?.pid).toBe(service.pid)
  expect(await executorOf(project)).not.toBe(executor)
  await until("the original chat committed its answer without a client", async () => entriesCarrying(project, chat, "chat finished."), (count) => count === 1)
  const viewer = await harness.attach(project)
  try {
    expect((await systemRows(viewer.client, chat)).filter((row) => row.startsWith("Interrupted") || row === "Resumed")).toEqual(["Interrupted by an unexpected exit", "Resumed"])
    expect((await sessionRow(viewer.client, closed)).lifecycleState).toBe("inactive")
    expect(provider.trace("ask").requests).toBe(1)
    const question = harness.toolUseIdFor(project, ask, "ask-1")
    expect(await answerChoice(viewer.client, ask, question, "Yes")).toMatchObject({ ok: true })
    await until("answer delivered", async () => provider.trace("ask").requests, (count) => count === 2)
    await until("the question's turn committed its answer", async () => entriesCarrying(project, ask, "Continuing after the answer."), (count) => count === 1)
    expect(provider.trace("ask")).toMatchObject({ requests: 2, continued: 0, crashContinuations: 0, crashRecorded: 0 })
    expect(provider.trace("chat")).toMatchObject({ requests: 2, continued: 0, crashContinuations: 1, crashRecorded: 1 })
    expect(provider.trace("idle").requests).toBe(1)
    expect(provider.trace("first").requests).toBe(1)
    expect(await owedWork(project)).toEqual([])
  } finally {
    await viewer.dispose()
    await stopAccountService()
  }
}, 180_000)

describe("the edges of a planned replacement", () => {
  test("the successor continues work that was admitted while the replacement waited, across surfaces and projects, but honors a person's interrupt", async () => {
    const projectA = makeProject("project-a")
    const projectB = makeProject("project-b")
    const projectC = makeProject("project-c")
    const firstA = await harness.attach(projectA)
    const firstB = await harness.attach(projectB)
    let cutFirst: string
    let lateChat: string
    let lateWorkflow: string
    let lateOpen: string
    try {
      cutFirst = await startHeldChat(firstA.client, provider, "cutFirst")
      const interrupted = await startHeldChat(firstA.client, provider, "person")
      await whileReplacementWaits(projectB, firstB.client, async () => {
        // A replacement never blocks input: a second surface of project A,
        // and one that opens project C.
        const second = await harness.attachWhileDraining(projectA)
        const opener = await harness.attachWhileDraining(projectC)
        try {
          expect(await second.client.dispatch({ type: "chat.interrupt", sessionId: interrupted })).toMatchObject({ ok: true })
          await until("the person's interrupt shows", () => systemRows(second.client, interrupted), (rows) => rows.includes("Interrupted"))
          lateChat = await startHeldChat(second.client, provider, "lateChat")
          lateWorkflow = await launchWorkflow(second.client, "lateWorkflow")
          await provider.entered("lateWorkflow")
          lateOpen = await startHeldChat(opener.client, provider, "lateOpen")
          expect(await serviceListening()).toBe(true)
        } finally {
          await Promise.allSettled([second.dispose(), opener.dispose()])
        }
      })
    } finally {
      await Promise.allSettled([firstA.dispose(), firstB.dispose()])
    }
    // The chat that launched the workflow waits for it, so it continues too.
    expect(await owedWork(projectA)).toEqual(expect.arrayContaining([cutFirst, lateChat!, lateWorkflow!]))
    expect(await owedWork(projectC)).toEqual([lateOpen!])

    await startSuccessor(tmp)
    await continuedOnce(["cutFirst", "lateChat", "lateOpen", "lateWorkflow"])
    // The step continues in its own conversation, the held request and then
    // the continued one, and never starts again.
    expect(provider.trace("lateWorkflow").requests).toBe(2)
    expect(provider.trace("person").requests).toBe(1)
    await stopAccountService()
  }, 240_000)

  test("a background command that work admitted while the replacement waited started survives the old service, and the successor adopts it and delivers its completion once", async () => {
    const projectG = makeProject("project-g")
    const projectH = makeProject("project-h")
    const firstG = await harness.attach(projectG)
    const firstH = await harness.attach(projectH)
    let server: string | undefined
    try {
      await startHeldChat(firstG.client, provider, "serverCutFirst")
      await whileReplacementWaits(projectH, firstH.client, async () => {
        const second = await harness.attachWhileDraining(projectG)
        try {
          server = await openChat(second.client, "admittedServer")
          await until("the admitted command started", async () => provider.commandStarted("admitted-server-1"), Boolean)
          await provider.entered("admittedServer")
        } finally {
          await second.dispose()
        }
      })
    } finally {
      await Promise.allSettled([firstG.dispose(), firstH.dispose()])
    }
    if (server === undefined) throw new Error("the admitted chat did not open")

    const pid = provider.commandPid("admitted-server-1")
    expect(() => process.kill(pid, 0)).not.toThrow()
    expect(handoverSessions(projectG)).toEqual([server])
    provider.continueOnSuccessor("admittedServer")
    await startSuccessor(tmp)
    await continuedOnce(["serverCutFirst", "admittedServer"])
    await until("the handed-over command adopted", async () => handoverSessions(projectG), (sessions) => sessions.length === 0)
    expect(provider.commandPid("admitted-server-1")).toBe(pid)
    expect(() => process.kill(pid, 0)).not.toThrow()

    provider.releaseCommand("admitted-server-1")
    await until("the completion delivered", async () => provider.trace("admittedServer").successorCompletedCommand, (count) => count > 0)
    expect(entriesCarrying(projectG, server, "fixture-command-finished")).toBe(1)
    expect(provider.commandLaunchCount("admitted-server-1")).toBe(1)
    expect(provider.trace("admittedServer").commandLaunches).toBe(1)
    expect(handoverSessions(projectG)).toEqual([])
    await stopAccountService()
  }, 240_000)

  test("a turn that cannot be saved yet does not hold the service's address, and the successor resumes it in silence", async () => {
    const project = makeProject("project-d")
    const first = await harness.attach(project)
    let chat: string
    try {
      chat = await startHeldChat(first.client, provider, "cutLimit")
      setInstalledBuild(`build-${crypto.randomUUID()}`, "1.0.0")
      const release = lockStore(project)
      const answer = requestCutover()
      const began = Date.now()
      try {
        // The stop cannot record the turn's end, and the service withdraws
        // anyway, so a successor can bind its address.
        await until("service withdrawn", serviceListening, (listening) => !listening)
        expect(Date.now() - began).toBeLessThan(10_000)
      } finally {
        release()
      }
      await retired(answer)
    } finally {
      await first.dispose()
    }
    // The one turn end is the exit's record, which no surface shows.
    expect(conversationEntryIds(project, chat).filter((id) => id.startsWith("itb-"))).toHaveLength(1)
    expect(await owedWork(project)).toEqual([chat])

    await startSuccessor(tmp)
    await continuedOnce(["cutLimit"])
    // The replacement is invisible: the transcript a client reads names no
    // interruption and no Resume.
    const viewer = await harness.attach(project)
    try {
      expect((await systemRows(viewer.client, chat)).filter((row) => row.startsWith("Interrupted") || row === "Resumed")).toEqual([])
    } finally {
      await viewer.dispose()
    }
    await stopAccountService()
  }, 180_000)

  test("an executor that dies before its stop saved the turn leaves its project open, and the successor continues the turn after the unexpected exit", async () => {
    const projectE = makeProject("project-e")
    const first = await harness.attach(projectE)
    let chat: string
    try {
      chat = await startHeldChat(first.client, provider, "cutKilled")
      const executor = await executorOf(projectE)
      setInstalledBuild(`build-${crypto.randomUUID()}`, "1.0.0")
      const release = lockStore(projectE)
      const answer = requestCutover()
      try {
        await until("service withdrawn", serviceListening, (listening) => !listening)
        process.kill(executor, "SIGKILL")
      } finally {
        release()
      }
      await retired(answer)
    } finally {
      await first.dispose()
    }
    expect(harness.leftOpen(projectE)).toBe(true)
    expect(await owedWork(projectE)).toEqual([chat])
    await startSuccessor(tmp)
    await until("the turn continued", async () => provider.trace("cutKilled").requests, (count) => count === 2)
    expect(provider.trace("cutKilled")).toMatchObject({ continued: 0, crashContinuations: 1, crashRecorded: 1 })
    await stopAccountService()
  }, 180_000)

  test("after an executor ends while a replacement waits, a tab's reattach starts nothing, and a person's message restarts it, is cut at the drain, and is resumed by the successor", async () => {
    const projectI = makeProject("project-i")
    const projectJ = makeProject("project-j")
    const firstI = await harness.attach(projectI)
    const firstJ = await harness.attach(projectJ)
    let chat: string
    try {
      const opened = await firstI.client.dispatch({ type: "chat.open" })
      if (!opened.ok || !opened.sessionId) throw new Error("chat did not open")
      chat = opened.sessionId
      // A call admitted in project J keeps the replacement requested: its
      // write waits on J's store, which the test holds. A running shell
      // command no longer delays a replacement, which hands it over. The
      // first chat creates J's store.
      expect(await firstJ.client.dispatch({ type: "chat.open" })).toMatchObject({ ok: true })
      const release = lockStore(projectJ)
      let call: Promise<unknown>
      try {
        call = firstJ.client.dispatch({ type: "chat.open" })
        setInstalledBuild(`build-${crypto.randomUUID()}`, "1.0.0")
        expect(await requestCutover()).toBe("busy")
        process.kill(await executorOf(projectI), "SIGKILL")
        await until("project I recovered", () => sessionRow(firstI.client, chat), (row) => row.lifecycleState === "inactive")
        // The tab reattaches its chat. The successor opens the project, so the
        // retiring service starts nothing for it, past the restart backoff.
        const reattach = firstI.client.dispatch({ type: "session.activate", sessionId: chat })
        // A read the project's history cannot serve is answered at once, as in
        // any paused project, and never waits on the reattach.
        expect(declinedByPausedProject(await firstI.client.query({ type: "commandUsageSnapshot" }).then(() => undefined, (error: unknown) => error))).toBe(true)
        await Bun.sleep(2_000)
        expect(await executorOf(projectI).catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("no executor serves"))
        // Nothing refuses the person's message: it restarts the executor here,
        // and the tab's reattach joins that generation.
        expect(await firstI.client.dispatch({ type: "session.send", sessionId: chat, input: TASKS.restarted })).toMatchObject({ ok: true })
        await provider.entered("restarted")
        expect(await reattach).toMatchObject({ ok: true })
      } finally {
        release()
      }
      // The call returns, nothing delays the replacement, and the drain cuts the message's turn.
      expect(await call).toMatchObject({ ok: true })
      await until("service withdrawn", serviceListening, (listening) => !listening)
      expect(await joinIsolatedAccountService(userDataRoot)).toBe(SERVE_EXIT.restart)
    } finally {
      await Promise.allSettled([firstI.dispose(), firstJ.dispose()])
    }

    expect(await owedWork(projectI)).toEqual([chat])
    await startSuccessor(tmp)
    await continuedOnce(["restarted"])
    await stopAccountService()
  }, 180_000)
})
