import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { containNotifyFailures } from "../../../../../../src/orchestration/app-service/executor/execution/contained-notify.js"
import { Log } from "../../../../../../src/infra/diagnostics/log.js"
import type { NotificationEpisodeInput } from "../../../../../../src/infra/substrate/events/notification-episode.js"

const secret = "Reconnect the account named private-account-name."
const episode: NotificationEpisodeInput = { type: "raise", occurrence: { sourceId: "runtime:probe", title: "Probe needs attention", message: secret, severity: "warning", action: { kind: "open-settings" } } }
const records: { readonly message: unknown; readonly fields: { readonly [key: string]: unknown } | undefined }[] = []
let errorLog: ReturnType<typeof spyOn> | undefined

beforeEach(() => { errorLog = spyOn(Log.create({ service: "notify" }), "error").mockImplementation((message, fields) => { records.push({ message, fields }) }) })
afterEach(() => {
  errorLog?.mockRestore()
  records.length = 0
})

describe("contained notify", () => {
  test("contains delivery failures and reports repeat counts separately at recovery and shutdown", async () => {
    let refusing = true
    const contained = containNotifyFailures(async () => { if (refusing) throw new Error("Notification capacity exceeded") })

    for (let attempt = 0; attempt < 3; attempt += 1) await expect(contained.notify(episode)).resolves.toBeUndefined()
    expect(records.map(({ message }) => message)).toEqual(["notification delivery failed"])

    refusing = false
    await contained.notify(episode)
    expect(records).toEqual([
      { message: "notification delivery failed", fields: { error: "Notification capacity exceeded", operation: "raise" } },
      { message: "notification delivery failed again", fields: { error: "Notification capacity exceeded", count: 2, windowMs: expect.any(Number) } },
    ])

    // The recovery ended the condition, so the next failure records in full again.
    refusing = true
    await contained.notify(episode)
    expect(records.map(({ message }) => message).at(-1)).toBe("notification delivery failed")
    await contained.notify(episode)
    contained.end()
    expect(JSON.stringify(records)).not.toContain(secret)
    expect(records.slice(2).map(({ message, fields }) => [message, fields?.count])).toEqual([
      ["notification delivery failed", undefined],
      ["notification delivery failed again", 1],
    ])
  })
})
