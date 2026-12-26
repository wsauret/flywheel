import { describe, expect, it, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import * as containedDirectories from "../../../../../../src/infra/platform/files/descriptor-directory.js"
import type { ContainedFileMetadata, ContainedFileSnapshot } from "../../../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { EditPublicationResult } from "../../../../../../src/infra/platform/files/descriptor-directory/edit-publication.js"
import { hostPublicationOnWorker } from "../../../../../../src/infra/process/locks/publication-host.js"
import { type FileEditAuthority, FileEditRefusal, publishFileEdits as publishSharedFileEdits } from "../../../../../../src/orchestration/agent-runtime/tools/file-edits/file-edit-operation.js"
import { type ExpectedFileState, observeFileState } from "../../../../../../src/orchestration/agent-runtime/tools/file-edits/file-state.js"
import { RetainedFileEditAuthority } from "../../../../../../src/orchestration/agent-runtime/tools/file-edits/retained-file-edit-host.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { publishToolFileEdits as publishFileEdits } from "../../../../../../src/orchestration/agent-runtime/tools/edit/file-edit-tool-adapter.js"
import { createRecordingFileMutationStore, makeContext } from "../_fixtures.js"
import { asAsyncEventReadSurface, PersistenceWriteRefused } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { readMutationEvidenceFiles } from "../../../../../../src/infra/substrate/file-mutations/mutation-evidence.js"
import { MutationEvidenceSchema } from "../../../../../../src/infra/substrate/file-mutations/mutation-evidence-schema.js"
import { readSessionContentRange } from "../../../../../../src/infra/substrate/session-content.js"
import { Schema } from "effect"
import { asRecord } from "../../../../../../src/infra/guards/record.js"
import { withStore } from "../../../session/file-mutation-recovery-fixture.js"

interface FakeAuthorityOptions {
  readonly canonicalPath?: string
  /** How the publication of the path ends, or undefined when it lands. */
  readonly refusal?: (path: string) => Exclude<EditPublicationResult, { readonly status: "published" }> | undefined
}

const POSIX_METADATA: ContainedFileMetadata = { kind: "posix", mode: 0o644 }
const ROOT = resolve("/repo")
const rooted = (name: string): string => resolve(ROOT, name)
const createDirectory = temporaryDirectories()

function fakeAuthority(path: string, events: string[], options: FakeAuthorityOptions = {}): FileEditAuthority {
  const snapshot: ContainedFileSnapshot = { content: Buffer.from("before"), identity: `id:${path}`, linkCount: 1, executable: false, metadata: POSIX_METADATA }
  return {
    canonicalPath: options.canonicalPath ?? path,
    admittedFile: { identity: snapshot.identity, byteLength: snapshot.content.byteLength },
    admittedSnapshot: () => snapshot,
    admittedMetadata: () => snapshot.metadata,
    admittedSha256: () => createHash("sha256").update(snapshot.content).digest("hex"),
    text: "before",
    mayCreateMissingParents: false,
    encode: (content) => Buffer.from(content),
    publish: async (bytes) => {
      events.push(`publish:${path}`)
      return options.refusal?.(path) ?? { status: "published", after: bytes && snapshot }
    },
    defaultPublicationMetadata: () => POSIX_METADATA,
    close: () => { events.push(`close:${path}`) },
  }
}

describe("shared file edit publication", () => {
  it("completes an empty plan after admission without publication or mutation facts", async () => {
    const events: string[] = []
    const recorder = createRecordingFileMutationStore()
    const result = await publishSharedFileEdits({ executionCwd: ROOT, sessionEventWriter: recorder.writer, origin: { kind: "tool_call", toolUseId: "unchanged" } }, {
      paths: ["a"],
      admit: path => fakeAuthority(path, events),
      plan: () => [],
    })
    expect(result).toEqual({ status: "completed", committedPrefix: [], untouchedSuffix: [], conflicts: [] })
    expect(events).toEqual([`close:${rooted("a")}`])
    expect(recorder.facts).toEqual([])
    expect(recorder.prepared).toEqual([])
  })
  it("lets pending client reads run between the slow target opens of concurrent admissions", async () => {
    const root = createDirectory("concurrent-admissions-")
    const names = ["a", "b", "c", "d"]
    for (const name of names) writeFileSync(join(root, name), "before")
    let opens = 0
    let opensSinceRead = 0
    let mostOpensBetweenReads = 0
    const open = containedDirectories.openExistingContainedDirectory
    using _slowOpen = spyOn(containedDirectories, "openExistingContainedDirectory").mockImplementation((...args) => {
      const started = performance.now()
      while (performance.now() - started < 10) { /* One native open can spend a task slice. */ }
      opens++
      mostOpensBetweenReads = Math.max(mostOpensBetweenReads, ++opensSinceRead)
      return open(...args)
    })
    const clientReads = setInterval(() => { opensSinceRead = 0 }, 0)
    try {
      const outcomes = await Promise.all(names.map(name => publishSharedFileEdits({ executionCwd: root }, {
        paths: [name],
        admit: path => RetainedFileEditAuthority.admitWritable(path, root),
        plan: () => [],
      })))
      expect(outcomes.map(outcome => outcome.status)).toEqual(names.map(() => "completed"))
    } finally { clearInterval(clientReads) }
    expect(opens).toBe(names.length)
    expect(mostOpensBetweenReads).toBe(1)
  })

  it("bounds a long single-line model preview and retains all patch bytes beside SQLite before returning its reference", async () => {
    await withStore(async fixture => {
      const before = '"\\雪'.repeat(30_000)
      const after = "replacement\n"
      const target = join(fixture.root, "long.txt")
      writeFileSync(target, before)
      const result = await publishFileEdits(makeContext({
        executionCwd: fixture.root, sessionId: fixture.sessionId, toolUseId: "long-edit",
        sessionEventWriter: fixture.writer, projectionReader: asAsyncEventReadSurface(fixture.store),
      }), {
        label: "Edit", paths: ["long.txt"],
        admit: path => RetainedFileEditAuthority.admitWritable(path, fixture.root, Number.POSITIVE_INFINITY),
        plan: admitted => admitted.map(entry => ({ admitted: entry, after })),
      })
      expect(result.outcome).toBe("ok")
      expect(Buffer.byteLength(JSON.stringify({ content: result.content }))).toBeLessThanOrEqual(16 * 1024)
      expect(result.content).toContain("(Change details not shown.)")
      const details = asRecord(result.details)
      expect(details?.mutation).toBeUndefined()
      const evidence = Schema.decodeUnknownSync(MutationEvidenceSchema)(details?.mutationEvidence)
      const read = async (sha256: string) => fixture.store.readSessionContentNode!(fixture.sessionId, sha256)
      const page = await readMutationEvidenceFiles(evidence, 0, 1, read)
      if (page.kind !== "available" || page.files[0]?.kind !== "applied" || page.files[0].file.patch.kind !== "retained") throw new Error("missing patch")
      const file = page.files[0].file
      if (file.patch.kind !== "retained") throw new Error("missing retained patch")
      const windows: Buffer[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const window = await readSessionContentRange(file.patch.reference, offset, 16 * 1024, read)
        if (window.kind !== "available") throw new Error("missing patch bytes")
        windows.push(Buffer.from(window.base64, "base64"))
        offset = window.nextOffset
      }
      expect(windows.length).toBeGreaterThan(1)
      const patch = Buffer.concat(windows)
      expect(createHash("sha256").update(patch).digest("hex")).toBe(file.patch.reference.sha256)
      expect(patch.toString("utf8")).toContain(`-${before}\n`)
      expect(patch.toString("utf8")).toContain("+replacement\n")
      expect(readFileSync(target, "utf8")).toBe(after)
    })
  })

  it.each(["preparation", "publication"] as const)("preserves the typed persistence refusal at %s", async (stage) => {
    const events: string[] = []
    const store = createRecordingFileMutationStore()
    const refusal = new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 129, limitBytes: 128 })
    const publishing = publishSharedFileEdits({
      executionCwd: ROOT,
      origin: { kind: "tool_call", toolUseId: "save" },
      sessionEventWriter: {
        ...store.writer,
        ...(stage === "preparation"
          ? { swapInFlight: async () => { throw refusal } }
          : { transaction: async () => { throw refusal } }),
      },
    }, {
      paths: ["a", "b"],
      admit: path => fakeAuthority(path, events),
      plan: admitted => admitted.map(entry => ({ admitted: entry, after: "after" })),
    })
    await expect(publishing).rejects.toBe(refusal)
    expect(refusal.stage).toBe(stage)
    expect(events.filter(event => event.startsWith("publish:"))).toEqual(stage === "preparation" ? [] : [`publish:${rooted("a")}`])
    expect(store.changes).toHaveLength(0)
  })
  it("classifies a failed final manifest as a final-result refusal and preserves its settled artifacts", async () => {
    const store = createRecordingFileMutationStore()
    const refusal = new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 129, limitBytes: 128 })
    const events: string[] = []
    const publishing = publishFileEdits(makeContext({
      executionCwd: ROOT, toolUseId: "manifest-failure",
      sessionEventWriter: {
        ...store.writer,
        stageSessionContentNodes: async nodes => {
          if (store.changes.length > 0 && nodes.some(row => row.node.kind === "records")) throw refusal
          await store.writer.stageSessionContentNodes(nodes)
        },
      },
    }), {
      label: "Edit", paths: ["a"],
      admit: path => fakeAuthority(path, events),
      plan: admitted => admitted.map(entry => ({ admitted: entry, after: "after" })),
    })
    await expect(publishing).rejects.toBe(refusal)
    expect(refusal.stage).toBe("final-result")
    expect(store.changes).toHaveLength(1)
    expect(store.facts).toContainEqual(expect.objectContaining({ type: "file.artifact.recorded", version: 4, payload: expect.objectContaining({ evidence: expect.objectContaining({ displayPath: "a" }) }) }))
  })
  it("retains original access and actual readback access rather than planned metadata", async () => {
    const store = createRecordingFileMutationStore()
    const result = await publishSharedFileEdits({
      executionCwd: ROOT, origin: { kind: "tool_call", toolUseId: "access" }, sessionEventWriter: store.writer,
    }, {
      paths: ["a"],
      admit: path => {
        const authority = fakeAuthority(path, [])
        const admitted = { ...authority.admittedSnapshot()!, metadata: { kind: "posix" as const, mode: 0o4754 } }
        return {
          ...authority,
          admittedSnapshot: () => admitted,
          admittedMetadata: () => admitted.metadata,
          publish: async () => ({ status: "published", after: { ...admitted, metadata: { kind: "posix", mode: 0o754 } } }),
        }
      },
      plan: admitted => admitted.map(entry => ({ admitted: entry, after: "after", metadata: { kind: "posix" as const, mode: 0o4754 } })),
    })
    expect(result.status).toBe("completed")
    expect(store.facts[0]).toMatchObject({
      type: "file.changed", version: 4,
      payload: { beforeAccess: { kind: "posix", mode: 0o4754 }, afterAccess: { kind: "posix", mode: 0o754 } },
    })
  })

  it("encodes every output before durable preparation and publishes those exact buffers", async () => {
    const store = createRecordingFileMutationStore()
    const buffers = new Map<string, Buffer>()
    let encodes = 0
    const result = await publishSharedFileEdits({
      executionCwd: ROOT, origin: { kind: "tool_call", toolUseId: "encoded" },
      sessionEventWriter: {
        ...store.writer,
        swapInFlight: async (...args) => {
          expect(encodes).toBe(2)
          return store.writer.swapInFlight(...args)
        },
      },
    }, {
      paths: ["a", "b"],
      admit: path => {
        const authority = fakeAuthority(path, [])
        return {
          ...authority,
          encode: content => {
            encodes += 1
            const bytes = Buffer.from(content)
            buffers.set(path, bytes)
            return bytes
          },
          publish: async bytes => {
            expect(bytes).toBe(buffers.get(path)!)
            return authority.publish(bytes)
          },
        }
      },
      plan: admitted => admitted.map(entry => ({ admitted: entry, after: "after" })),
      withQueues: async (_keys, run) => {
        expect(store.prepared).toHaveLength(1)
        return run()
      },
    })
    expect(result.status).toBe("completed")
    expect(encodes).toBe(2)
  })

  it("plans before entering one deduplicated sorted queue and publishes the exact settled prefix", async () => {
    const events: string[] = []
    const result = await publishFileEdits(makeContext({ executionCwd: ROOT }), {
      label: "Patch",
      paths: ["b.ts", "alias.ts", "a.ts"],
      admit: (resolvedPath) => {
        events.push(`admit:${resolvedPath}`)
        return fakeAuthority(resolvedPath, events, {
          canonicalPath: resolvedPath === rooted("alias.ts") ? rooted("a.ts") : resolvedPath,
          refusal: (path) => path === rooted("b.ts") ? { status: "not_applied", error: new Error("stale") } : undefined,
        })
      },
      withQueues: async (keys, run) => {
        events.push(`queue:${keys.join(",")}`)
        return run()
      },
      plan: (admitted) => {
        events.push(`plan:${admitted.map(entry => entry.path).join(",")}`)
        return [admitted[0]!, admitted[2]!, admitted[1]!].map(entry => ({ admitted: entry, after: `after:${entry.path}` }))
      },
    })

    expect(result.outcome).toBe("error")
    expect(result.content).toBe("Patch failed at b.ts: the change was not applied: stale\nDurably committed: none\nUntouched: a.ts, alias.ts")
    expect(result.details).toEqual({
      changedFiles: { total: 0, samples: [] }, indeterminateFiles: { total: 0, samples: [] }, remainingFiles: { total: 2, samples: ["a.ts", "alias.ts"] },
      current: { path: "b.ts", status: "not_applied", reason: "publication", error: "stale" },
    })
    expect(events).toEqual([
      `admit:${rooted("b.ts")}`, `admit:${rooted("alias.ts")}`, `admit:${rooted("a.ts")}`,
      "plan:b.ts,alias.ts,a.ts",
      `queue:${rooted("a.ts")},${rooted("b.ts")}`,
      `publish:${rooted("b.ts")}`,
      `close:${rooted("a.ts")}`, `close:${rooted("alias.ts")}`, `close:${rooted("b.ts")}`,
    ])
  })

  it("keeps an indeterminate current publication separate from its untouched suffix", async () => {
    const events: string[] = []
    const result = await publishFileEdits(makeContext({ executionCwd: ROOT }), {
      label: "Patch",
      paths: ["a", "b"],
      admit: (resolvedPath) => fakeAuthority(resolvedPath, events, {
        refusal: (path) => path === rooted("a") ? { status: "indeterminate", error: new Error("directory fsync failed") } : undefined,
      }),
      plan: (admitted) => admitted.map(entry => ({ admitted: entry, after: "after" })),
    })

    expect(result.outcome).toBe("error")
    expect(result.content).toBe("Patch failed at a: the file may have changed: directory fsync failed\nDurably committed: none\nUntouched: b")
    expect(result.details).toEqual({
      changedFiles: { total: 0, samples: [] }, indeterminateFiles: { total: 1, samples: ["a"] }, remainingFiles: { total: 1, samples: ["b"] },
      current: { path: "a", status: "uncertain", stage: "publication", publication: "unknown", settlement: "pending", error: "directory fsync failed" },
    })
  })

  it.each([
    ["a read back that fails after the change landed", async () => ({ status: "unverified" as const, error: new Error("a contains different bytes after publication") }), { stage: "readback", publication: "applied" }],
    ["a publication whose thread ended before it answered", async () => { throw new Error("the file-publication Worker ended before it answered") }, { stage: "publication", publication: "unknown" }],
  ])("stops the operation as uncertain at %s", async (_name, publish, reached) => {
    const result = await publishSharedFileEdits({ executionCwd: ROOT }, {
      paths: ["a", "b"],
      admit: path => ({ ...fakeAuthority(path, []), publish }),
      plan: admitted => admitted.map(entry => ({ admitted: entry, after: "after" })),
    })
    expect(result).toMatchObject({ status: "uncertain", ...reached, settlement: "pending", committedPrefix: [], current: { plan: { admitted: { path: "a" } } } })
    expect(result.untouchedSuffix).toHaveLength(1)
  })

  it.skipIf(process.platform === "win32")("leaves the file unchanged when the turn is interrupted while its edit waits for the publication Worker", async () => {
    const dir = createDirectory("edit-withdrawal-")
    const target = join(dir, "a.txt")
    writeFileSync(target, "before")
    const controller = new AbortController()
    await using hosts = new AsyncDisposableStack()
    const result = await publishSharedFileEdits({ executionCwd: dir, signal: controller.signal }, {
      paths: ["a.txt"],
      admit: async path => {
        const authority = await RetainedFileEditAuthority.admitWritable(path, dir)
        const publish = authority.publish.bind(authority)
        return Object.assign(authority, {
          publish: (...args: Parameters<typeof publish>) => {
            // The Worker gets its messages only after the abort, so the edit still waits then, however fast it starts.
            const sent: (() => void)[] = []
            using held = spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, message: Parameters<Worker["postMessage"]>[0]) { sent.push(() => { this.postMessage(message, []) }) })
            const host = hostPublicationOnWorker()
            hosts.defer(() => host.close())
            const publishing = publish(...args)
            controller.abort()
            held.mockRestore()
            for (const deliver of sent) deliver()
            return publishing
          },
        })
      },
      plan: admitted => admitted.map(entry => ({ admitted: entry, after: "after" })),
    })
    expect(result).toMatchObject({ status: "not_applied", reason: "cancelled", committedPrefix: [], conflicts: [] })
    expect(readFileSync(target, "utf8")).toBe("before")
  })

  it("interrupts before the next publication when cancellation lands between items", async () => {
    const controller = new AbortController()
    const events: string[] = []
    const result = await publishFileEdits(makeContext({ executionCwd: ROOT, signal: controller.signal }), {
      label: "Patch",
      paths: ["a", "b", "c"],
      admit: (resolvedPath) => {
        const authority = fakeAuthority(resolvedPath, events)
        return {
          ...authority,
          publish: async (bytes, metadata) => {
            if (resolvedPath === rooted("a")) controller.abort()
            return authority.publish(bytes, metadata)
          },
        }
      },
      plan: (admitted) => admitted.map(entry => ({ admitted: entry, after: "after" })),
    })

    expect(result.outcome).toBe("interrupted")
    expect(result.content).toBe("Patch interrupted before b was published: the file was not changed\nDurably committed: a\nUntouched: c")
    expect(result.details).toEqual({
      changedFiles: { total: 1, samples: ["a"] }, indeterminateFiles: { total: 0, samples: [] }, remainingFiles: { total: 1, samples: ["c"] },
      current: { path: "b", status: "not_applied", reason: "cancelled" },
    })
    expect(events.filter(event => event.startsWith("publish:"))).toEqual([`publish:${rooted("a")}`])
  })

  it("does not replan while a prepared operation waits in the queue", async () => {
    let plans = 0
    const queued = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const publishing = publishFileEdits(makeContext({ executionCwd: ROOT }), {
      label: "Edit",
      paths: ["a"],
      admit: (resolvedPath) => fakeAuthority(resolvedPath, []),
      withQueues: async (_keys, run) => {
        queued.resolve()
        await release.promise
        return run()
      },
      plan: (admitted) => {
        plans += 1
        return admitted.map(entry => ({ admitted: entry, after: "after" }))
      },
    })
    await queued.promise
    expect(plans).toBe(1)
    release.resolve()
    const result = await publishing
    expect(result.outcome).toBe("ok")
    expect(result.content).toBe("Updated a\n@@ -1,1 +1,1 @@\n-before\n\\ No newline at end of file\n+after\n\\ No newline at end of file")
    expect(plans).toBe(1)
  })

  it("reports a refusal verbatim and names authored paths in other failures", async () => {
    const refused = await publishFileEdits(makeContext({ executionCwd: ROOT }), {
      label: "Edit",
      paths: ["a"],
      admit: (resolvedPath) => fakeAuthority(resolvedPath, []),
      plan: () => { throw new FileEditRefusal("caller refused the edit") },
    })
    expect(refused).toEqual({ content: "caller refused the edit", outcome: "error" })

    const failed = await publishFileEdits(makeContext({ executionCwd: ROOT }), {
      label: "Edit",
      paths: ["a"],
      admit: (resolvedPath) => { throw new Error(`${resolvedPath} is not valid UTF-8`) },
      plan: () => [],
    })
    expect(failed).toEqual({ content: "Edit failed: a is not valid UTF-8", outcome: "error" })
  })

  it("publishes exact bytes and excludes every target whose state left the caller's expected state", async () => {
    const dir = createDirectory("file-edit-expected-")
    const at = (name: string) => join(dir, name)
    writeFileSync(at("binary.bin"), Buffer.from([0, 1, 2]))
    writeFileSync(at("raced.txt"), "old")
    writeFileSync(at("pinned.txt"), "pin")
    symlinkSync(createDirectory("file-edit-outside-"), at("link"))
    const expectedFile = (name: string) => {
      const state = observeFileState(at(name))
      if (state.kind !== "file") throw new Error(`${name} is not a file`)
      return { ...state, sha256: createHash("sha256").update(readFileSync(at(name))).digest("hex") }
    }
    const expected = new Map<string, ExpectedFileState>([
      ["binary.bin", expectedFile("binary.bin")],
      ["raced.txt", expectedFile("raced.txt")],
      ["pinned.txt", { ...expectedFile("pinned.txt"), sha256: "0".repeat(64) }],
      ["created.bin", { kind: "absent" }],
      ["taken.txt", { kind: "absent" }],
      // Absent through the link, but admission below the root follows no link, so it is no target this operation owns.
      [join("link", "planted.txt"), { kind: "absent" }],
    ])
    writeFileSync(at("raced.txt"), "new")
    writeFileSync(at("taken.txt"), "someone else")
    const planned: string[] = []
    const result = await publishSharedFileEdits({ executionCwd: dir }, {
      paths: [...expected.keys()],
      expected,
      admit: path => RetainedFileEditAuthority.admitWritable(path, dir, Number.POSITIVE_INFINITY),
      plan: admitted => admitted.map(entry => {
        planned.push(entry.path)
        return { admitted: entry, after: new Uint8Array([0xff, 0x00, 0x0d, 0x0a]) }
      }),
    })

    expect(result.status).toBe("completed")
    expect(result.conflicts).toEqual(["raced.txt", "pinned.txt", "taken.txt", join("link", "planted.txt")])
    expect(result.committedPrefix.map(entry => entry.mutation)).toEqual([undefined, undefined])
    expect(planned).toEqual(["binary.bin", "created.bin"])
    expect([...readFileSync(at("binary.bin"))]).toEqual([0xff, 0x00, 0x0d, 0x0a])
    expect([...readFileSync(at("created.bin"))]).toEqual([0xff, 0x00, 0x0d, 0x0a])
    expect(readFileSync(at("raced.txt"), "utf8")).toBe("new")
    expect(readFileSync(at("pinned.txt"), "utf8")).toBe("pin")
    expect(readFileSync(at("taken.txt"), "utf8")).toBe("someone else")
    expect(existsSync(at(join("link", "planted.txt")))).toBe(false)
  })

  it("settles a target another writer changed after admission as a conflict alone and still publishes the rest", async () => {
    const dir = createDirectory("file-edit-late-conflict-")
    const at = (name: string) => join(dir, name)
    writeFileSync(at("a.txt"), "a")
    writeFileSync(at("b.txt"), "b")
    const store = createRecordingFileMutationStore()
    const fingerprint = (name: string) => {
      const state = observeFileState(at(name))
      if (state.kind !== "file") throw new Error(`${name} is not a file`)
      return state
    }
    const expected = new Map<string, ExpectedFileState>([["a.txt", fingerprint("a.txt")], ["b.txt", fingerprint("b.txt")]])
    const queued = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const running = publishSharedFileEdits({ executionCwd: dir, origin: { kind: "tool_call", toolUseId: "late" }, sessionEventWriter: store.writer }, {
      paths: ["a.txt", "b.txt"],
      expected,
      admit: path => RetainedFileEditAuthority.admitWritable(path, dir, Number.POSITIVE_INFINITY),
      plan: admitted => admitted.map(entry => ({ admitted: entry, after: new TextEncoder().encode(`${entry.path} landed`) })),
      withQueues: async (_keys, run) => {
        queued.resolve()
        await release.promise
        return run()
      },
    })
    await queued.promise
    writeFileSync(at("a.txt"), "another writer")
    release.resolve()
    const result = await running

    expect(result).toMatchObject({ status: "completed", conflicts: ["a.txt"] })
    expect(result.committedPrefix.map(publication => publication.plan.admitted.path)).toEqual(["b.txt"])
    expect(readFileSync(at("a.txt"), "utf8")).toBe("another writer")
    expect(readFileSync(at("b.txt"), "utf8")).toBe("b.txt landed")
    expect(store.changes).toHaveLength(1)
    expect(store.prepared.at(-1)?.payload).toBeNull()
  })
})
