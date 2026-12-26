import { createHash, randomUUID } from "node:crypto"

let seed: { readonly entropy: string; made: number } | undefined

/** An identity that must be unique outside this computer, such as a process id that the project's session records. It is
 *  an ordinary random UUID, except on a cloud machine: machines start from one memory image, so their random sources can
 *  return equal values (ARCH-BOUNDARIES-021). */
export function uniqueId(): string {
  if (seed === undefined) return randomUUID()
  seed.made += 1
  const hex = createHash("sha256").update(`${seed.entropy}\0${seed.made}`).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** Makes every later identity of this process follow from `entropy`, a value that the project's computer made for it. */
export function seedUniqueIds(entropy: string): void {
  seed = { entropy, made: 0 }
}
