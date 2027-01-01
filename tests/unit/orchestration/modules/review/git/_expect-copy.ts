import { expect } from "bun:test"

/** Checks that `src/orchestration/modules/review/git/<name>.ts` is the stored upstream file with `edits` applied, below
 *  its own header, which ends at the first empty line. Each edit names text that the upstream file holds. */
export async function expectCopy(name: string, sha256: string, edits: readonly (readonly [original: string, edited: string])[]): Promise<void> {
  const upstream = await Bun.file(new URL(`upstream-${name}.txt`, import.meta.url)).text()
  expect(new Bun.CryptoHasher("sha256").update(upstream).digest("hex")).toBe(sha256)
  const expected = edits.reduce((text, [original, edited]) => {
    expect(text).toContain(original)
    return text.replaceAll(original, () => edited)
  }, upstream)
  const copy = await Bun.file(new URL(`../../../../../../src/orchestration/modules/review/git/${name}.ts`, import.meta.url)).text()
  expect(copy.slice(copy.indexOf("\n\n") + 2)).toBe(expected)
}
