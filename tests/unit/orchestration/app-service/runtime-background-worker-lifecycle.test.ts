import { describe, expect, test } from "bun:test"
import { createRuntimeBackgroundProjectMap, createRuntimeBackgroundProjectOperations } from "../../../../src/orchestration/app-service/background/runtime-background-projects.js"

describe("runtime background Worker lifecycle", () => {
  test("isolates sibling projects and can release and reopen one", async () => {
    const opens: string[] = []
    const closes: string[] = []
    const projects = createRuntimeBackgroundProjectMap((projectRoot) => {
      opens.push(projectRoot)
      return { projectRoot, close: async () => { closes.push(projectRoot) } }
    })

    const a = projects.get("/project/a")
    const b = projects.get("/project/b")
    expect(a.projectRoot).toBe("/project/a")
    expect(b.projectRoot).toBe("/project/b")
    expect(projects.get("/project/a")).toBe(a)

    await projects.release("/project/a")
    expect(closes).toEqual(["/project/a"])
    expect(projects.get("/project/b")).toBe(b)
    expect(projects.get("/project/a")).not.toBe(a)
    expect(opens).toEqual(["/project/a", "/project/b", "/project/a"])

    await projects.dispose()
    await projects.dispose()
    expect(closes).toEqual(["/project/a", "/project/b", "/project/a"])
    expect(() => projects.get("/project/c")).toThrow("shutting down")
  })

  test("Worker disposal joins a project release that waits for accepted reads and refuses new ones", async () => {
    const operations = createRuntimeBackgroundProjectOperations()
    const closed: string[] = []
    const projects = createRuntimeBackgroundProjectMap(() => ({
      close() {
        closed.push("closing")
        return operations.close(() => { closed.push("cancelled") }, async () => { closed.push("disposed") })
      },
    }))
    projects.get("/project")
    const read = Promise.withResolvers<string>()
    const accepted = operations.run(() => read.promise)
    const release = projects.release("/project")
    const disposal = projects.dispose().then(() => { closed.push("worker disposed") })
    await expect(operations.run(async () => "late")).rejects.toThrow("closing")
    expect(closed).toEqual(["closing", "cancelled"])
    read.resolve("settled")
    await expect(accepted).resolves.toBe("settled")
    await Promise.all([release, disposal])
    await projects.release("/project")
    expect(closed).toEqual(["closing", "cancelled", "disposed", "worker disposed"])
  })
})
