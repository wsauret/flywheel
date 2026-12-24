/** Returns a function that runs `task` one run at a time. A call during a run
 *  asks for one more run after it, however many such calls arrive, and receives
 *  the promise that settles after that later run. So the work a call asks for
 *  always starts after the call, no two runs overlap, and a trigger that fires
 *  faster than `task` finishes never queues more than one run.
 *
 *  It serves a check that reads state with an asynchronous call: the answer of
 *  an overlapping run could arrive after the answer of a later one and replace
 *  it. A task that throws or rejects fails the calls that wait then, and the
 *  next call starts a new run. */
export function coalescedRuns(task: () => void | Promise<void>): () => Promise<void> {
  let pending: PromiseWithResolvers<void> | undefined
  let again = false
  const start = async (settled: PromiseWithResolvers<void>): Promise<void> => {
    try {
      do {
        again = false
        await task()
      } while (again)
      pending = undefined
      settled.resolve()
    } catch (error) {
      pending = undefined
      settled.reject(error)
    }
  }
  return () => {
    if (pending !== undefined) {
      again = true
      return pending.promise
    }
    // Stored before the task starts, because the task can call this function before its first await.
    const settled = Promise.withResolvers<void>()
    pending = settled
    void start(settled)
    return settled.promise
  }
}
