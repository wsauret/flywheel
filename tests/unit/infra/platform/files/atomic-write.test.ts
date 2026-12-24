import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { POSIX_FILE_MODES } from "../../../../helpers/posix-modes.js"
import * as fs from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { appendFileEnsuringDir, flushToDrive, fsyncDirectory, writeFileAtomic, writePartsAtomic } from "../../../../../src/infra/platform/files/atomic-write.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporary = temporaryDirectories()

test("appendFileEnsuringDir creates missing parents and keeps earlier lines", () => {
  const filePath = join(temporary("atomic-write-test-"), "nested", "log.jsonl")
  appendFileEnsuringDir(filePath, "first\n")
  appendFileEnsuringDir(filePath, "second\n")

  expect(fs.readFileSync(filePath, "utf8")).toBe("first\nsecond\n")
})

describe("writePartsAtomic", () => {
  const parts = [new Uint8Array([1, 2]), new Uint8Array(), new Uint8Array(5 * 1024 * 1024).fill(7)]

  test("writes the parts one after the other, and replaces the file whole", async () => {
    const filePath = join(temporary("atomic-write-test-"), "state")
    fs.writeFileSync(filePath, "old")
    await writePartsAtomic(filePath, parts, { mode: 0o600, signal: new AbortController().signal })
    expect(Buffer.concat(parts).equals(fs.readFileSync(filePath))).toBe(true)
    if (POSIX_FILE_MODES) expect(fs.statSync(filePath).mode & 0o777).toBe(0o600)
  })

  test("leaves the old file and no other when its signal aborts during the write", async () => {
    const directory = temporary("atomic-write-test-")
    const filePath = join(directory, "state")
    fs.writeFileSync(filePath, "old")
    const stop = new AbortController()
    const written = writePartsAtomic(filePath, parts, { mode: 0o600, signal: stop.signal })
    // The write passed its first look at the signal and opens its temporary file.
    stop.abort(new Error("no more time"))
    await expect(written).rejects.toThrow("no more time")
    expect(fs.readdirSync(directory)).toEqual(["state"])
    expect(fs.readFileSync(filePath, "utf8")).toBe("old")
  })
})

describe("fsyncDirectory", () => {
  test("does not open the directory on Windows", () => {
    const open = spyOn(fs, "openSync").mockImplementation(() => { throw new Error("opened"); })
    try {
      expect(() => fsyncDirectory("C:\\unavailable", "win32")).not.toThrow()
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })
})

describe("flushToDrive", () => {
  test("on Windows flushes a file through a writable handle, and opens no directory", () => {
    const directory = temporary("atomic-write-flush-")
    const file = join(directory, "store")
    fs.writeFileSync(file, "bytes")
    using open = spyOn(fs, "openSync")
    using flush = spyOn(fs, "fsyncSync")
    flushToDrive(directory, "win32")
    expect(open).not.toHaveBeenCalled()
    flushToDrive(file, "win32")
    expect(open.mock.calls).toEqual([[file, "r+"]])
    expect(flush).toHaveBeenCalledTimes(1)
  })

  test.skipIf(process.platform !== "darwin")("on macOS asks the drive to empty its cache, for a file and a directory, where a plain fsync does not", () => {
    const directory = temporary("atomic-write-flush-")
    const file = join(directory, "store")
    fs.writeFileSync(file, "bytes")
    using plain = spyOn(fs, "fsyncSync")
    flushToDrive(file)
    flushToDrive(directory)
    expect(plain).not.toHaveBeenCalled()
  })

  test.skipIf(process.platform !== "darwin")("on macOS takes the plain fsync only where the full flush is not supported, and throws every other failure", () => {
    using plain = spyOn(fs, "fsyncSync")
    // The device file system answers ENOTSUP for its directory, as a volume without the full flush does.
    flushToDrive("/dev")
    expect(plain).toHaveBeenCalledTimes(1)
    // The null device answers ENODEV, and a plain fsync of it would succeed.
    expect(() => flushToDrive("/dev/null")).toThrow(expect.objectContaining({ code: "ENODEV" }))
    expect(plain).toHaveBeenCalledTimes(1)
  })
})

describe("writeFileAtomic", () => {
  const testDir = fs.mkdtempSync(join(tmpdir(), "atomic-write-mode-test-"))

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true })
  })

  test("sets restrictive temp permissions before writing bytes", () => {
    const original = fs.writeFileSync
    const write = spyOn(fs, "writeFileSync").mockImplementation((fd, content, encoding) => {
      if (typeof fd !== "number") throw new TypeError("expected a file descriptor")
      if (POSIX_FILE_MODES) expect(fs.fstatSync(fd).mode & 0o777).toBe(0o600)
      return original(fd, content, encoding)
    })
    try {
      const filePath = join(testDir, "secret.json")
      writeFileAtomic(filePath, "secret", { mode: 0o600 })
      if (POSIX_FILE_MODES) expect(fs.statSync(filePath).mode & 0o777).toBe(0o600)
    } finally {
      write.mockRestore()
    }
  })

  test("fsyncs the parent directory after a durable rename", () => {
    if (process.platform === "win32") return
    const original = fs.fsyncSync
    let syncedDirectory = false
    const fsync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) syncedDirectory = true
      return original(fd)
    })
    try {
      writeFileAtomic(join(testDir, "config.toml"), "theme = \"default\"\n", { durableDirectorySync: true })
      expect(syncedDirectory).toBe(true)
    } finally {
      fsync.mockRestore()
    }
  })

  test("preserves raw byte content", () => {
    const filePath = join(testDir, "raw.bin")
    const bytes = Uint8Array.from([0, 0xef, 0xbb, 0xbf, 0xc3, 0xa9, 255])
    writeFileAtomic(filePath, bytes)
    expect(fs.readFileSync(filePath)).toEqual(Buffer.from(bytes))
  })
})
