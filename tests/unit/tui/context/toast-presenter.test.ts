import { describe, expect, test } from "bun:test"
import { createToastPresenter } from "../../../../src/tui/context/toast-presenter.js"

interface ShownToast {
  message: string
  variant: "info" | "warning" | "error" | "success"
  duration?: number
}

describe("toast presenter", () => {
  test("deduplicates display fields by family and key until the key changes or the family resets", () => {
    const shown: ShownToast[] = []
    const presenter = createToastPresenter((options) => { shown.push(options) })

    const failure = { message: "boom", variant: "error", duration: 7000, dedupeKey: "s1\0boom" } as const
    presenter.present("session.load_failed", failure)
    presenter.present("session.load_failed", { ...failure })
    // A different family is its own dedup domain.
    presenter.present("config.invalid", { message: "boom", variant: "error", dedupeKey: failure.dedupeKey })

    expect(shown).toEqual([
      { message: "boom", variant: "error", duration: 7000 },
      { message: "boom", variant: "error" },
    ])
    presenter.present("config.invalid", { message: "boom", variant: "error" })
    presenter.present("config.invalid", { message: "boom again", variant: "error" })
    presenter.present("config.invalid", { message: "boom again", variant: "error" })
    expect(shown.slice(2)).toEqual([{ message: "boom", variant: "error" }, { message: "boom again", variant: "error" }])
    presenter.reset("config.invalid")
    presenter.present("config.invalid", { message: "boom again", variant: "error" })
    expect(shown).toHaveLength(5)
    expect(shown.at(-1)).toEqual({ message: "boom again", variant: "error" })
  })
})
