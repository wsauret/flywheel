import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { openContainedDirectory } from "../../../../../src/infra/platform/files/descriptor-directory.js"
import type { ContainedDirectory } from "../../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { publishEdit, type EditPublicationRequest } from "../../../../../src/infra/platform/files/descriptor-directory/edit-publication.js"
import { RetainedFileEditAuthority } from "../../../../../src/orchestration/agent-runtime/tools/file-edits/retained-file-edit-host.js"

const isPosix = process.platform !== "win32"
let workspace: string

beforeEach(() => { workspace = mkdtempSync(join(tmpdir(), "retained-file-edit-")) })
afterEach(() => { rmSync(workspace, { recursive: true, force: true }) })

describe("retained file edit authority", () => {
  it.skipIf(!isPosix)("creates a project file and its missing parents with the permissions the user's own tools would give them", async () => {
    const target = join(workspace, "new", "nested", "file.ts")
    const authority = await RetainedFileEditAuthority.admitWritable(target)
    const umask = process.umask()
    try {
      expect((await authority.publish(Buffer.from("made\n"))).status).toBe("published")
    } finally { authority.close() }

    expect(fs.statSync(target).mode & 0o777).toBe(0o666 & ~umask)
    expect(fs.statSync(join(workspace, "new")).mode & 0o777).toBe(0o777 & ~umask)
    expect(fs.statSync(join(workspace, "new", "nested")).mode & 0o777).toBe(0o777 & ~umask)
  })

  it("refuses same-identity byte changes before publication", async () => {
    const target = join(workspace, "target.txt")
    writeFileSync(target, "before")
    const authority = await RetainedFileEditAuthority.admit(target)
    try {
      writeFileSync(target, "changed")
      expect(await authority.publish(Buffer.from("after"))).toMatchObject({ status: "not_applied", error: expect.objectContaining({ message: expect.stringContaining("no longer matches") }) })
      expect(readFileSync(target, "utf8")).toBe("changed")
    } finally { authority.close() }
  })

  it("bounds publication comparison by the admitted byte length", async () => {
    const target = join(workspace, "target.txt")
    writeFileSync(target, "before")
    const authority = await RetainedFileEditAuthority.admit(target)
    try {
      writeFileSync(target, "x".repeat(1024 * 1024))
      expect(await authority.publish(Buffer.from("after"))).toMatchObject({ status: "not_applied", error: expect.objectContaining({ message: expect.stringContaining("7-byte read limit") }) })
      expect(readFileSync(target).byteLength).toBe(1024 * 1024)
    } finally { authority.close() }
  })

  it.skipIf(!isPosix)("refuses same-identity access changes before publication", async () => {
    const target = join(workspace, "target.txt")
    writeFileSync(target, "before", { mode: 0o644 })
    const authority = await RetainedFileEditAuthority.admit(target)
    try {
      chmodSync(target, 0o600)
      expect(await authority.publish(Buffer.from("after"))).toMatchObject({ status: "not_applied", error: expect.objectContaining({ message: expect.stringContaining("no longer matches") }) })
      expect(readFileSync(target, "utf8")).toBe("before")
    } finally { authority.close() }
  })

  it("does not create missing parents until publication", async () => {
    const selected = join(workspace, "selected")
    const missing = join(selected, "missing")
    mkdirSync(selected)
    const authority = await RetainedFileEditAuthority.admitWritable(join(missing, "nested", "target.bin"), selected)
    try {
      expect(authority.admittedFile).toBeUndefined()
      expect(authority.text).toBeUndefined()
      expect(existsSync(missing)).toBe(false)
      await authority.publish(Buffer.from([0, 1, 2]))
      expect(readFileSync(join(missing, "nested", "target.bin"))).toEqual(Buffer.from([0, 1, 2]))
    } finally { authority.close() }
  })

  it("reports indeterminate when publication fails after parent materialization starts", async () => {
    const selected = join(workspace, "selected")
    const missing = join(selected, "missing")
    mkdirSync(selected)
    const authority = await RetainedFileEditAuthority.admitWritable(join(missing, "blocked", "target.bin"), selected)
    try {
      mkdirSync(missing)
      writeFileSync(join(missing, "blocked"), "not a directory")
      expect(await authority.publish(Buffer.from("content"))).toMatchObject({ status: "indeterminate" })
      expect(existsSync(join(missing, "blocked", "target.bin"))).toBe(false)
    } finally { authority.close() }
  })

  it.skipIf(!isPosix)("reports indeterminate when the backend returns not_applied after creating parents", async () => {
    const parent = join(workspace, "missing", "nested")
    const target = join(parent, "target.txt")
    const authority = await RetainedFileEditAuthority.admitWritable(target)
    const original = fs.fsyncSync
    const fsync = spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (fs.fstatSync(fd).isFile()) {
        expect(existsSync(parent)).toBe(true)
        throw new Error("staged file fsync failed")
      }
      return original(fd)
    })
    try {
      expect(await authority.publish(Buffer.from("content"))).toMatchObject({
        status: "indeterminate", error: expect.objectContaining({ message: "staged file fsync failed" }),
      })
      expect(existsSync(parent)).toBe(true)
      expect(existsSync(target)).toBe(false)
    } finally { fsync.mockRestore(); authority.close() }
  })

  it("leaves no directory artifacts when closed without publication", async () => {
    const selected = join(workspace, "selected")
    const missing = join(selected, "missing")
    mkdirSync(selected)
    const authority = await RetainedFileEditAuthority.admitWritable(join(missing, "target.bin"), selected)
    authority.close()
    expect(existsSync(missing)).toBe(false)
  })

  it.skipIf(!isPosix)("refuses a link planted in a missing component before publication", async () => {
    const selected = join(workspace, "selected")
    const outside = join(workspace, "outside")
    mkdirSync(selected)
    mkdirSync(outside)
    const authority = await RetainedFileEditAuthority.admitWritable(join(selected, "missing", "target.bin"), selected)
    try {
      symlinkSync(outside, join(selected, "missing"))
      expect(await authority.publish(Buffer.from("unsafe"))).toMatchObject({ status: "indeterminate", error: expect.objectContaining({ message: expect.stringMatching(/symlink|contained path escapes/i) }) })
      expect(existsSync(join(outside, "target.bin"))).toBe(false)
    } finally { authority.close() }
  })

  it.skipIf(!isPosix)("publishes through the retained physical parent after an authored alias is swapped", async () => {
    const physical = join(workspace, "physical")
    const replacement = join(workspace, "replacement")
    mkdirSync(physical)
    mkdirSync(replacement)
    const alias = join(workspace, "alias")
    symlinkSync(physical, alias)
    const target = join(alias, "target.txt")
    writeFileSync(join(physical, "target.txt"), "before")
    const authority = await RetainedFileEditAuthority.admitWritable(target, alias)
    try {
      renameSync(alias, join(workspace, "old-alias"))
      symlinkSync(replacement, alias)
      await authority.publish(Buffer.from("after"))
      expect(readFileSync(join(physical, "target.txt"), "utf8")).toBe("after")
      expect(authority.canonicalPath).toBe(resolve(realpathSync(physical), "target.txt"))
    } finally { authority.close() }
  })

  it.skipIf(!isPosix)("names the folder that it holds, also when an alias on the path moves during admission", async () => {
    for (const folder of ["first", "second"]) mkdirSync(join(workspace, folder))
    const alias = join(workspace, "alias")
    symlinkSync(join(workspace, "first"), alias)
    const admission = RetainedFileEditAuthority.admitWritable(join(alias, "target.txt"))
    rmSync(alias)
    symlinkSync(join(workspace, "second"), alias)
    const authority = await admission
    try {
      expect((await authority.publish(Buffer.from("content"))).status).toBe("published")
      expect(readFileSync(authority.canonicalPath, "utf8")).toBe("content")
    } finally { authority.close() }
  })

  it("conditionally deletes only the admitted target", async () => {
    const target = join(workspace, "target.txt")
    writeFileSync(target, "before")
    const authority = await RetainedFileEditAuthority.admitWritable(target, workspace)
    try {
      writeFileSync(target, "changed")
      expect(await authority.publish(undefined)).toMatchObject({ status: "not_applied", error: expect.objectContaining({ message: expect.stringContaining("no longer matches") }) })
      expect(readFileSync(target, "utf8")).toBe("changed")
    } finally { authority.close() }
  })
})

describe("writable admission", () => {
  it("finds the deepest existing parent without creating directories", async () => {
    const target = join(workspace, "missing", "nested", "file.txt")
    const authority = await RetainedFileEditAuthority.admitWritable(target)
    try {
      expect(existsSync(join(workspace, "missing"))).toBe(false)
      await authority.publish(Buffer.from("created"))
      expect(readFileSync(target, "utf8")).toBe("created")
    } finally { authority.close() }
  })
})

describe("the read back of a publication", () => {
  const change = (directory: ContainedDirectory, bytes: Uint8Array | undefined): EditPublicationRequest => ({
    path: "target.txt", name: "target.txt", missingDirectories: [], admitted: directory.readFileSnapshot("target.txt", 1024), maxBytes: 1024, bytes, metadata: undefined,
  })

  // Another program can take the name between the change and its read back.
  it("reports a landed change whose target then holds something else as unverified", () => {
    const target = join(workspace, "target.txt")
    writeFileSync(target, "before")
    const directory = openContainedDirectory(workspace, [])
    try {
      const { publishFileBytesThrough, removeFileIfSnapshot } = directory
      using _replaced = spyOn(directory, "publishFileBytesThrough").mockImplementation((...args) => {
        const attempt = publishFileBytesThrough.apply(directory, args)
        writeFileSync(target, "other")
        return attempt
      })
      using _planted = spyOn(directory, "removeFileIfSnapshot").mockImplementation((...args) => {
        const attempt = removeFileIfSnapshot.apply(directory, args)
        writeFileSync(target, "planted")
        return attempt
      })
      expect(publishEdit(directory, change(directory, Buffer.from("after")))).toMatchObject({ status: "unverified", error: { message: "target.txt contains different bytes after publication" } })
      expect(publishEdit(directory, change(directory, undefined))).toMatchObject({ status: "unverified", error: { message: "target.txt is not absent after publication" } })
      expect(readFileSync(target, "utf8")).toBe("planted")
    } finally { directory.close() }
  })
})
