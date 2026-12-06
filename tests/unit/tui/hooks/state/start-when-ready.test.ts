import { expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { startWhenReady } from "../../../../../src/tui/hooks/state/start-when-ready.js"

function harness(initialPhase: string | null = "loading") {
  let starts = 0
  const owner = createRoot(dispose => {
    const [firstFrame, setFirstFrame] = createSignal(false)
    const [startupPhase, setStartupPhase] = createSignal<string | null>(initialPhase)
    startWhenReady(() => firstFrame() && startupPhase() === null, () => { starts++ })
    return { dispose, setFirstFrame, setStartupPhase }
  })
  return { ...owner, starts: () => starts }
}

const waitForTimer = () => new Promise<void>(resolve => setTimeout(resolve, 0))

it("starts the deferred readings once, only after stable post-frame readiness", async () => {
  const interrupted = harness(null)
  interrupted.setFirstFrame(true)
  interrupted.setStartupPhase("connecting")
  await waitForTimer()
  expect(interrupted.starts()).toBe(0)
  interrupted.setStartupPhase(null)
  await waitForTimer()
  expect(interrupted.starts()).toBe(1)
  interrupted.setStartupPhase("connecting")
  interrupted.setStartupPhase(null)
  await waitForTimer()
  expect(interrupted.starts()).toBe(1)
  interrupted.dispose()

  const phaseBeforeFrame = harness()
  phaseBeforeFrame.setStartupPhase(null)
  await waitForTimer()
  expect(phaseBeforeFrame.starts()).toBe(0)
  phaseBeforeFrame.setFirstFrame(true)
  await waitForTimer()
  expect(phaseBeforeFrame.starts()).toBe(1)
  phaseBeforeFrame.dispose()

  const readyBeforeFrame = harness(null)
  await waitForTimer()
  expect(readyBeforeFrame.starts()).toBe(0)
  readyBeforeFrame.setFirstFrame(true)
  readyBeforeFrame.dispose()
  await waitForTimer()
  expect(readyBeforeFrame.starts()).toBe(0)
})
