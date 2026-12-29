/** A start time on the reader's clock, with its date when it is not today. */
export function formatClock(timestamp: number, locale?: string, now = Date.now()): string {
  const parts = formatClockParts(timestamp, locale, now)
  return parts.date === undefined ? parts.time : `${parts.date} · ${parts.time}`
}

/** The same clock inside a sentence, such as `12:07 AM` or `Dec 27, 2026, 2:10 AM`. */
export function formatMoment(timestamp: number): string {
  const { time, date } = formatClockParts(timestamp)
  return date === undefined ? time : `${date}, ${time}`
}

/** The same clock and optional date as separate layout parts. */
export function formatClockParts(timestamp: number, locale?: string, now = Date.now()) {
  const date = new Date(timestamp)
  const today = new Date(now)
  return {
    time: date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }),
    date: date.toDateString() === today.toDateString() ? undefined : date.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" }),
  }
}

