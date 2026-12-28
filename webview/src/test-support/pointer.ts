/** Runs `mount` on a device whose main pointer is `pointer`, for a surface that asks once, as it mounts. */
export function withPointer(pointer: "fine" | "coarse", mount: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "matchMedia")
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: (query: string) => ({ matches: query === `(pointer: ${pointer})` }) })
  try { mount() } finally {
    if (previous) Object.defineProperty(globalThis, "matchMedia", previous)
    else Reflect.deleteProperty(globalThis, "matchMedia")
  }
}
