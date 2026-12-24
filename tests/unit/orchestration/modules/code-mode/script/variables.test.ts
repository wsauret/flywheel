import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeScriptRuntime } from "../../../../../../src/orchestration/modules/code-mode/script/runtime.js"

const LIMIT = 1024 * 1024

/** Runs scripts one after another, each over the entries that the one before left. */
function branch() {
  const entries = new Map<string, string>()
  const runtime = makeScriptRuntime({ descriptors: [], call: () => Effect.die("no tools"), maxToolCalls: 0, maxLogBytes: 0, maxTextBytes: 0 })
  return {
    entries,
    async run(source: string) {
      const result = await Effect.runPromise(runtime.execute(source, [...entries]))
      for (const [key, value] of result.writes ?? []) {
        if (value === undefined) entries.delete(key)
        else entries.set(key, value)
      }
      return { ...result, text: result.ok ? JSON.stringify(result.value) : [result.error.message, ...result.error.suggestions ?? []].join("\n"), notes: result.notes ?? [] }
    },
    chars: () => [...entries].reduce((sum, [key, value]) => sum + key.length + value.length, 0),
  }
}

/** Source text that declares `name` with a value that takes about `chars` stored characters. */
function noise(name: string, chars: number, seed: number): string {
  return `const ${name} = (() => { let x = ${seed}, out = ""; while (out.length < ${chars}) { x = (x * 48271) % 2147483647; out += String.fromCharCode(33 + x % 64 + (x % 64 > 0 ? 1 : 0)) } return out })()`
}

describe("saved script variables", () => {
  test("a script with no variable saves nothing, and an unknown name lists the saved ones within a bound", async () => {
    const chat = branch()
    expect(await chat.run("store('n', 1); return [1].map((x) => x + 1)")).toMatchObject({ ok: true, writes: [["n", "1"]] })
    expect((await chat.run("return missing")).text).not.toContain("Saved variables")
    await chat.run("const first = 1; let second = 2")
    expect((await chat.run("return missing")).text).toEndWith("Saved variables: first, second.")
    await chat.run(Array.from({ length: 300 }, (_, index) => `const generated${index} = ${index}`).join("\n"))
    const { text } = await chat.run("return missing")
    expect(text).toMatch(/Saved variables: first, second, .*, and \d+ more\.$/)
    expect(text.length).toBeLessThan(1_200)
  })

  test("over the limit, the least recently used variables go first, by name, and the rest stays", async () => {
    const chat = branch()
    await chat.run(`const helper = () => "kept"; ${noise("oldest", 300_000, 1)}`)
    await chat.run(noise("middle", 300_000, 2))
    await chat.run(noise("newest", 300_000, 3))
    await chat.run("helper(); oldest.length")
    const over = await chat.run(noise("latest", 300_000, 4))
    expect(over.notes).toEqual([`Variables not saved for later scripts: middle. Reason: the saved variables of a chat share a limit of ${LIMIT} stored characters with store().`])
    expect(over.variables?.dropped).toEqual([{ reason: "limit", names: 1, characters: expect.any(Number) }])
    expect(chat.chars()).toBeLessThanOrEqual(LIMIT)
    expect((await chat.run("return middle.length")).text).toStartWith("The script did not start, because it uses 'middle', which was not saved: the saved variables of a chat share a limit")
    expect((await chat.run("return [helper(), oldest.length, newest.length, latest.length, typeof middle]")).text).toBe('["kept",300000,300000,300000,"undefined"]')
  })

  test("a variable that can never fit goes alone, not the older ones", async () => {
    const chat = branch()
    await chat.run(`const helper = () => "kept"; ${noise("older", 200_000, 1)}`)
    expect((await chat.run(noise("huge", 2_000_000, 2))).notes).toEqual([expect.stringContaining("later scripts: huge. Reason")])
    expect((await chat.run("return [helper(), older.length]")).text).toBe('["kept",200000]')
  })

  test("variables give way to store() data, and none is kept when it leaves no room", async () => {
    const chat = branch()
    await chat.run(`${noise("big", 400_000, 1)}; const small = 1`)
    const fill = (keys: string) => `for (const key of ${keys}) store(key, "x".repeat(262_100))`
    expect((await chat.run(fill('["a", "b", "c"]'))).notes).toEqual([expect.stringContaining("later scripts: big. Reason")])
    const full = await chat.run(`store("d", "x".repeat(262_130)); store("e", "x".repeat(20)); return small`)
    expect(full).toMatchObject({ ok: true, value: 1, notes: [expect.stringContaining("later scripts: small. Reason")] })
    expect(chat.entries.size).toBe(5)
    expect((await chat.run("return [load('d').length, typeof small]")).text).toBe('[262130,"undefined"]')
    expect((await chat.run("return small")).text).toContain("Unknown identifier 'small'")
  })

  test("ends the session when a secret cannot be dropped by name, and leaves no entry with it", async () => {
    const chat = branch()
    await chat.run("const plain = 1")
    const changed = await chat.run(`Array.prototype.header = "Bearer " + "a".repeat(30); return plain`)
    expect(changed).toMatchObject({ ok: true, value: 1, notes: [expect.stringContaining("later scripts: plain. Reason: a variable that holds a recognized secret is never saved")] })
    expect((await chat.run("return plain")).text).toStartWith("The script did not start, because it uses 'plain'")
    expect((await chat.run("const plain = [].header; return typeof plain")).text).toBe('"undefined"')
  })

  test("remembers a bounded number of dropped names, and never lets a forgotten one read as undefined", async () => {
    const chat = branch()
    const secrets = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `const ${prefix}${index} = "Bearer " + "a".repeat(30)`).join("\n")
    await chat.run(`${secrets("first", 300)}\nconst plain = 1`)
    expect((await chat.run("return plain")).text).toBe("1")
    // The engine cannot remove a name, so a session with too many dropped ones ends.
    const ended = await chat.run(secrets("second", 300))
    expect(ended.notes.at(-1)).toContain("later scripts: plain. Reason")
    expect((await chat.run("return second299")).text).toContain("recognized secret")
    expect((await chat.run("return first0")).text).toContain("Unknown identifier 'first0'")
    expect((await chat.run("const again = 1; return again")).notes).toEqual([])
    expect((await chat.run("return again")).text).toBe("1")
  })
})
