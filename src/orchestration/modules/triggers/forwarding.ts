import { Log } from "../../../infra/diagnostics/log.js"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { readBounded } from "../../../infra/supervision/commands/bounded-stream.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"
import { watchChange, watchProjection, type Watch } from "./facts.js"
import { githubEnvironment } from "./github-reading.js"

const log = Log.create({ service: "triggers" })
const events = "pull_request,pull_request_review,pull_request_review_comment,issue_comment,check_run,check_suite,status"

/** One attempt per authorized watch while this executor is open. A failed
 * extension never prevents the independent poll or retries on every poll. */
export function createForwarding(services: ModuleProcessServices, run: OwnedCommandRunner, wake: (id: string) => Promise<void>) {
  const subscriptions = new Map<string, AbortController>()
  const tasks = new Set<Promise<void>>()
  let closed = false
  let unsubscribe: (() => void) | undefined

  async function listen(id: string, repo: string, signal: AbortSignal) {
    const env = githubEnvironment()
    const list = await run(["gh", "extension", "list"], { env, signal })
    if (list.exitCode !== 0 || !/^gh webhook\s+cli\/gh-webhook(?:\s|$)/mu.test(list.stdout)) {
      if (!signal.aborted) log.info("watch polling only", { watchId: id, reason: "missing-extension" })
      return
    }
    if (signal.aborted || !await services.admitModule("triggers", "Forward watch events") || signal.aborted) return
    const child = await services.launcher.spawnOwned([
      "gh", "extension", "exec", "webhook", "forward", "--repo", repo, "--events", events,
    ], { env, stdin: "ignore", priority: "background" })
    const stop = () => { void child.terminate() }
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop()
    try {
      // Without a URL the extension writes payloads to stdout, one per line.
      // No payload bytes enter a log, the cursor or the assignment.
      const drain = async () => {
        if (!child.stdout) return
        for await (const chunk of child.stdout) {
          if (signal.aborted) return
          if (chunk.includes(10)) await wake(id)
        }
      }
      await Promise.all([drain(), readBounded(child.stderr, 0, "head"), child.exited])
      if (!signal.aborted) log.info("watch polling only", { watchId: id, reason: "forwarder-ended" })
    } finally {
      signal.removeEventListener("abort", stop)
      await child.terminate()
    }
  }

  function track(work: Promise<void>, watchId?: string) {
    const task = work.catch(() => log.info("watch polling only", { watchId, reason: "forwarding-failed" }))
      .finally(() => tasks.delete(task))
    tasks.add(task)
  }

  function update(id: string, watch: Watch | null) {
    if (closed || !services.enabled() || !watch || watch.paused || watch.source.kind !== "pull" || !watch.source.forward) {
      subscriptions.get(id)?.abort()
      subscriptions.delete(id)
    } else if (!subscriptions.has(id)) {
      const controller = new AbortController()
      subscriptions.set(id, controller)
      track(listen(id, watch.source.repo, controller.signal), id)
    }
  }

  function restore() {
    if (!services.enabled()) {
      for (const id of subscriptions.keys()) update(id, null)
    } else if (!closed) {
      track(watchProjection(services.projectionReader).replay().then(({ watches }) => {
        for (const [id, watch] of watches) update(id, watch)
      }))
    }
  }

  function close() {
    closed = true
    unsubscribe?.()
    unsubscribe = undefined
    for (const id of subscriptions.keys()) update(id, null)
  }

  return {
    start() {
      unsubscribe = services.onStored(facts => {
        for (const fact of facts) {
          const change = watchChange(fact)
          if (change) update(change.id, change.watch)
        }
      })
      restore()
    },
    restore,
    close,
    async dispose() { close(); await Promise.all(tasks) },
  }
}
