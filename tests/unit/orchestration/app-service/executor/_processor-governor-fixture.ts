import type { ContainerProcessor } from "../../../../../src/infra/process/container/container-processor.js"
import { createProcessorGovernor, type ProcessorGovernor } from "../../../../../src/orchestration/app-service/executor/processor-governor.js"

export type ProcessorTurns = Parameters<Parameters<ProcessorGovernor["join"]>[0]["send"]>[0]
type ProcessorClaims = Parameters<ReturnType<ProcessorGovernor["join"]>["claim"]>[0]

/** Containers with a set number of runnable threads and a set processor use
 *  while they run, and neither while held, and a timer the test fires. A
 *  reading, and the check that follows the stops of a hold, each take
 *  `listingMs`. */
export function harness(options: { readonly budget: number; readonly holdFails?: ReadonlySet<string>; readonly listingMs?: number; readonly memory?: NonNullable<Parameters<typeof createProcessorGovernor>[0]>["memory"] }) {
  const running = new Map<string, { readonly threads: number; readonly used: number }>()
  const seconds = new Map<string, number>()
  const stopped = new Set<string>()
  const unanswered = new Set<string>()
  let now = 0
  /** How much of the present second is over. */
  let tickMs = 0
  const pass = (ms: number): void => {
    now += ms
    for (const [token, { used }] of running) if (!stopped.has(token)) seconds.set(token, (seconds.get(token) ?? 0) + used * ms / 1_000)
  }
  const list = (): void => {
    pass(options.listingMs ?? 0)
    tickMs += options.listingMs ?? 0
  }
  const changes: { readonly token: string; readonly held: boolean; readonly at: number }[] = []
  const holds: string[] = []
  const releases: string[] = []
  const continued: string[] = []
  const sampled: string[][] = []
  let holdCalls = 0
  let memoryTick: (() => void) | undefined
  let tick: (() => void) | undefined
  let cancels = 0
  const processor: ContainerProcessor = {
    measure(refs) {
      sampled.push(refs.map((ref) => ref.token))
      list()
      return new Map(refs.filter((ref) => !unanswered.has(ref.token)).map((ref) => [ref.token, { threads: stopped.has(ref.token) ? 0 : running.get(ref.token)?.threads ?? 0, seconds: seconds.get(ref.token) ?? 0 }]))
    },
    hold(refs) {
      holdCalls += 1
      const done = refs.map((ref) => ref.token).filter((token) => !options.holdFails?.has(token))
      holds.push(...done)
      for (const token of done) {
        stopped.add(token)
        changes.push({ token, held: true, at: now })
      }
      if (refs.length > 0) list()
      return new Set(done)
    },
    release(ref) {
      continued.push(ref.token)
      if (!stopped.delete(ref.token)) return
      releases.push(ref.token)
      changes.push({ token: ref.token, held: false, at: now })
    },
  }
  const governor = createProcessorGovernor({
    processor,
    ...(options.memory ? { memory: options.memory } : {}),
    budget: options.budget,
    clock: {
      now: () => now,
      every(run, ms) {
        if (ms === 250) {
          memoryTick = run
          return () => { memoryTick = undefined }
        }
        tick = run
        return () => { cancels += 1; tick = undefined }
      },
    },
  })
  const executor = (projectId: string, generation = 1) => {
    const sent: ProcessorTurns[] = []
    const member = governor.join({ projectId, generation, send: (turns) => sent.push(turns) })
    /** The containers that take turns, by the last set that was sent. */
    const turning = () => sent.at(-1)?.filter(({ others }) => others !== undefined).map(({ token }) => token)
    return { member, sent, turning }
  }
  return {
    governor, executor, holds, releases, continued, sampled, stopped,
    /** Every stop and continue, with its time. */
    changes,
    /** The containers that the kernel does not answer for. */
    unanswered,
    /** What the container does from now on while it runs: its threads that
     *  read as ready, and the cores of processor time it gets, which are the
     *  same on a machine with processors to spare. */
    use(token: string, threads: number, used = threads) { running.set(token, { threads, used }) },
    /** A member of the container ended and no other member collected it, so
     *  the container's processor time falls by what that member had used. */
    lose(token: string, used: number) { seconds.set(token, (seconds.get(token) ?? 0) - used) },
    /** Time passes, one second unless stated, and the governor ticks. A
     *  container counts from its first full interval. */
    advance(ms = 1_000) {
      pass(ms - tickMs)
      tickMs = 0
      tick?.()
    },
    /** Time passes in the present second, and the governor does not tick. */
    wait(ms: number) {
      pass(ms)
      tickMs += ms
    },
    sampleMemory: () => memoryTick?.(),
    ticking: () => tick !== undefined || memoryTick !== undefined,
    /** How often the governor asked for holds. */
    holdCalls: () => holdCalls,
    cancels: () => cancels,
  }
}

export const claim = (token: string, order: number, exempt = false): ProcessorClaims[number] => ({ token, pid: 100 + order, order, exempt })
