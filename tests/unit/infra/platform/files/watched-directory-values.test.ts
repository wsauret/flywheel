import { describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import * as filePromises from "node:fs/promises"
import { join } from "node:path"
import { heldDirectoryDerivation, leaseDirectoryWatch, noteDirectoryChange } from "../../../../../src/infra/platform/files/watched-directory-values.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { HOLDS_DIRECTORY_VALUES, synchronousFileCalls } from "../../../../helpers/held-directory-values.js"

const temporaryDirectory = temporaryDirectories()

/** Lets the next examination of `path` read the entry and then keeps its answer back until `answer`. */
function heldBackExamination(path: string) {
  const examined = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const lstat = filePromises.lstat
  const spy = spyOn(filePromises, "lstat").mockImplementation(new Proxy(lstat, {
    async apply(_target, _receiver, args: Parameters<typeof lstat>) {
      const stats = await lstat(...args)
      if (args[0] === path) {
        examined.resolve()
        await gate.promise
      }
      return stats
    },
  }))
  return { examined: examined.promise, answer: () => { gate.resolve() }, restore: () => { spy.mockRestore() } }
}

describe("a directory watch lease", () => {
  // Only a platform that holds values has inputs for a revalidation to examine.
  test.if(HOLDS_DIRECTORY_VALUES)("revalidates with no synchronous file call, keeps the values whose files are unchanged, and drops the value whose file changed", async () => {
    const directory = temporaryDirectory("watched-directory-values-")
    writeFileSync(join(directory, "kept"), "one")
    writeFileSync(join(directory, "edited"), "one")
    const derivation = (name: string) => {
      const held = heldDirectoryDerivation<{ readonly computed: number }>([name])
      let computed = 0
      return () => held.read(directory, () => {
        computed += 1
        return { computed }
      })
    }
    const kept = derivation("kept")
    const edited = derivation("edited")
    const absent = derivation("absent")
    const lease = leaseDirectoryWatch(directory)
    try {
      // Nothing is held before the first revalidation after the watch armed.
      expect([kept().computed, kept().computed]).toEqual([1, 2])
      await lease.revalidate(true)
      expect([kept().computed, edited().computed, absent().computed]).toEqual([3, 1, 1])
      const calls = synchronousFileCalls(directory)
      try {
        await lease.revalidate(true)
        expect([kept().computed, edited().computed, absent().computed]).toEqual([3, 1, 1])
        // An edit in place and a file that appears: no directory entry of the held values is renamed.
        writeFileSync(join(directory, "edited"), "changed")
        writeFileSync(join(directory, "absent"), "now here")
        await lease.revalidate(true)
        expect(calls.count()).toBe(0)
      } finally { calls.restore() }
      expect([kept().computed, edited().computed, absent().computed]).toEqual([3, 2, 2])
    } finally { lease.release() }
  })

  test.if(HOLDS_DIRECTORY_VALUES)("stops holding when another directory takes the path, and never confirms a watch that did not arm", async () => {
    const parent = temporaryDirectory("watched-directory-values-")
    const directory = join(parent, "watched")
    mkdirSync(directory)
    writeFileSync(join(directory, "file"), "one")
    const held = heldDirectoryDerivation<number>(["file"])
    let computed = 0
    const read = () => held.read(directory, () => {
      computed += 1
      return computed
    })
    const unarmed = leaseDirectoryWatch(directory)
    const lease = leaseDirectoryWatch(directory)
    try {
      await unarmed.revalidate(false)
      expect([read(), read()]).toEqual([1, 2])
      await lease.revalidate(true)
      expect([read(), read()]).toEqual([3, 3])
      renameSync(directory, `${directory}-detached`)
      mkdirSync(directory)
      writeFileSync(join(directory, "file"), "one")
      await lease.revalidate(true)
      expect([read(), read()]).toEqual([4, 5])
    } finally {
      lease.release()
      unarmed.release()
    }
  })

  test.if(HOLDS_DIRECTORY_VALUES)("never confirms when another directory takes the path right after the watch armed", async () => {
    const directory = join(temporaryDirectory("watched-directory-values-"), "watched")
    mkdirSync(directory)
    const held = heldDirectoryDerivation<number>(["file"])
    let computed = 0
    const read = () => held.read(directory, () => {
      computed += 1
      return computed
    })
    const lease = leaseDirectoryWatch(directory)
    try {
      renameSync(directory, `${directory}-detached`)
      mkdirSync(directory)
      await lease.revalidate(true)
      expect([read(), read()]).toEqual([1, 2])
    } finally { lease.release() }
  })

  test.if(HOLDS_DIRECTORY_VALUES)("keeps a value that is computed again while a revalidation examines the file of the value before it", async () => {
    const directory = temporaryDirectory("watched-directory-values-")
    const file = join(directory, "file")
    writeFileSync(file, "one")
    const held = heldDirectoryDerivation<number>(["file"])
    let computed = 0
    const read = () => held.read(directory, () => {
      computed += 1
      return computed
    })
    const lease = leaseDirectoryWatch(directory)
    const examination = heldBackExamination(file)
    try {
      await lease.revalidate(true)
      expect(read()).toBe(1)
      const revalidation = lease.revalidate(true)
      await examination.examined
      writeFileSync(file, "changed")
      noteDirectoryChange(directory, "file")
      expect(read()).toBe(2)
      examination.answer()
      await revalidation
      expect(read()).toBe(2)
    } finally {
      examination.answer()
      examination.restore()
      lease.release()
    }
  })

  test.if(HOLDS_DIRECTORY_VALUES)("never confirms a lease that is released during its revalidation", async () => {
    const directory = temporaryDirectory("watched-directory-values-")
    const file = join(directory, "file")
    writeFileSync(file, "one")
    const held = heldDirectoryDerivation<number>(["file"])
    let computed = 0
    const read = () => held.read(directory, () => {
      computed += 1
      return computed
    })
    // The confirmed lease gives the revalidation a file to examine. The pending one keeps the directory known after both ended.
    const confirmed = leaseDirectoryWatch(directory)
    const pending = leaseDirectoryWatch(directory)
    const lease = leaseDirectoryWatch(directory)
    const examination = heldBackExamination(file)
    try {
      await confirmed.revalidate(true)
      expect([read(), read()]).toEqual([1, 1])
      const revalidation = lease.revalidate(true)
      await examination.examined
      lease.release()
      examination.answer()
      await revalidation
      confirmed.release()
      expect([read(), read()]).toEqual([2, 3])
    } finally {
      examination.answer()
      examination.restore()
      for (const each of [lease, pending, confirmed]) each.release()
    }
  })
})
