import { createSignal } from "solid-js"

export interface UnreadWatch {
  readonly toolUseId: string
  readonly newLines: number
}

/** One resident transcript's unread lines, oldest unread watch first. The
 *  first event can follow a long history. Count that delivery alone, then
 *  use cumulative positions to ignore repeats and stale paints. */
export function createUnreadWatches() {
  const delivered = new Map<string, number>()
  const pending = new Map<string, UnreadWatch>()
  const [first, setFirst] = createSignal<UnreadWatch>()

  function update(toolUseId: string, newLines: number): void {
    if (newLines > 0) pending.set(toolUseId, { toolUseId, newLines })
    else pending.delete(toolUseId)
    setFirst(pending.values().next().value)
  }

  return {
    first,
    receive(toolUseId: string, count: number, added: number) {
      const previous = delivered.get(toolUseId) ?? count - added
      if (count <= previous) return
      delivered.set(toolUseId, count)
      update(toolUseId, (pending.get(toolUseId)?.newLines ?? 0) + count - previous)
    },
    seen(toolUseId: string, count: number) {
      const unread = pending.get(toolUseId)
      if (!unread) return
      const remaining = (delivered.get(toolUseId) ?? count) - count
      if (remaining < unread.newLines) update(toolUseId, remaining)
    },
  }
}
