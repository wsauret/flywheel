import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { createProjectToast, createToastState } from "../../../../src/tui/context/toast.js"

describe("createToastState", () => {
  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  it("adds a repeated toast's duration to its remaining time", () => {
    const toast = createToastState()
    toast.show({ message: "saved", variant: "info", duration: 24 })
    jest.advanceTimersByTime(10)
    toast.show({ message: "saved", variant: "info", duration: 24 })
    jest.advanceTimersByTime(37)
    expect(toast.current).toEqual({ message: "saved", variant: "info" })
    jest.advanceTimersByTime(1)
    expect(toast.current).toBeNull()
  })

  it("shows a success for three seconds and an error for eight by default", () => {
    const toast = createToastState()
    toast.show({ message: "saved", variant: "success" })
    jest.advanceTimersByTime(2999)
    expect(toast.current?.message).toBe("saved")
    jest.advanceTimersByTime(1)
    expect(toast.current).toBeNull()
    toast.show({ message: "invalid file", variant: "error" })
    jest.advanceTimersByTime(7999)
    expect(toast.current?.message).toBe("invalid file")
    jest.advanceTimersByTime(1)
    expect(toast.current).toBeNull()
  })

  it("replaces a toast immediately when only its message or variant changes", () => {
    const toast = createToastState()
    toast.show({ message: "first", variant: "info", duration: 20 })
    toast.show({ message: "second", variant: "info", duration: 20 })
    expect(toast.current).toEqual({ message: "second", variant: "info" })
    toast.show({ message: "second", variant: "error", duration: 0 })
    expect(toast.current).toEqual({ message: "second", variant: "error" })
    jest.advanceTimersByTime(20)
    expect(toast.current).toEqual({ message: "second", variant: "error" })
  })
})

describe("createProjectToast", () => {
  it("names the project in a notice from behind, also in one that follows a value, and leaves one from the project in front as it is", () => {
    const toast = createToastState()
    let inFront = true
    const project = createProjectToast(toast, { name: "store", inFront: () => inFront })
    project.show({ message: "saved", variant: "success" })
    expect(toast.current?.message).toBe("saved")
    inFront = false
    project.show({ message: "failed", variant: "error" })
    expect(toast.current?.message).toBe("store: failed")
    project.show(() => ({ message: "retrying", variant: "info" }))
    expect(toast.current?.message).toBe("store: retrying")
  })
})
