import { PROTOCOL_MODULES } from "../../../modules.js"
import type { HeaderReading, HeaderReadingAction, HeaderReadingPart, HeaderViews, ProtocolModule } from "../../../protocol-module.js"
import type { ModuleId } from "../../../runtime/module-ids.js"
import { KERNEL_HEADER_READINGS } from "./session-readings.js"

/** One reading as the header draws it and the header editor lists it. */
export interface HeaderRow {
  readonly id: string
  readonly label: string
  /** Empty when the reading takes no room; `words` then says why. */
  readonly parts: readonly HeaderReadingPart[]
  readonly words: string
  readonly action?: HeaderReadingAction
}

interface ModuleSelection {
  /** The enabled modules. Undefined is an unknown selection and hides no reading (ARCH-PROTOCOL-035). */
  readonly enabled: readonly ModuleId[] | undefined
  /** The registry, which only a test replaces. */
  readonly modules?: readonly ProtocolModule[]
}

interface HeaderSelection extends ModuleSelection {
  /** The saved list of reading ids, in the person's order. */
  readonly choice: readonly string[]
}

interface Arranged<Entry> {
  /** What the person chose, in order. */
  readonly chosen: readonly Entry[]
  /** Everything else that the person can choose, in catalog order. */
  readonly others: readonly Entry[]
}

/** Every reading that `modules` and the kernel contribute, in catalog order. */
const headerCatalog = (modules: readonly ProtocolModule[]): readonly HeaderReading[] => [...KERNEL_HEADER_READINGS, ...modules.flatMap((module) => module.header ?? [])]

/** The id of every reading that this build knows, also those of a module that
 *  is off, because a stored choice keeps its meaning meanwhile. */
export function headerReadingIds(): readonly string[] {
  return headerCatalog(PROTOCOL_MODULES).map(({ id }) => id)
}

const enabledModules = ({ enabled, modules = PROTOCOL_MODULES }: ModuleSelection): readonly ProtocolModule[] =>
  modules.filter((module) => enabled === undefined || enabled.includes(module.id))

/** A stored id that names no available reading is skipped. */
function arrange(selection: HeaderSelection): Arranged<HeaderReading> {
  const catalog = headerCatalog(enabledModules(selection))
  // A hand edit can name a reading twice; the clients key their nodes by id.
  const ids = [...new Set(selection.choice)]
  return {
    chosen: ids.flatMap((id) => catalog.find((reading) => reading.id === id) ?? []),
    others: catalog.filter((reading) => !ids.includes(reading.id)),
  }
}

/** Finds the id of the command that an enabled module declares under a `hostCommands` key. */
function hostCommands(selection: ModuleSelection): (key: string) => string | undefined {
  const commands = enabledModules(selection).flatMap((module) => module.hostCommands ?? [])
  return (key) => commands.find((command) => command.key === key)?.commandId
}

/** The id of the command that shows what the chat sends, which a client's own explanation of the context reading
 *  offers. Undefined while no enabled module has one. */
export function contextContentsCommand(selection: ModuleSelection): string | undefined {
  return hostCommands(selection)("contextContents")
}

/** Every reading that the person can choose now, with what each says. The
 *  header draws the `chosen` rows that have parts, and the header editor lists
 *  `chosen` and then `others`. While the person is `editing` the header, a
 *  chosen reading with nothing to say has its placeholder as its parts. It
 *  reads only `views`, so it is safe per tick. */
export function composeHeader(selection: HeaderSelection & { readonly views: Omit<HeaderViews, "hostCommand">; readonly editing: boolean }): Arranged<HeaderRow> {
  const { chosen, others } = arrange(selection)
  const commandId = hostCommands(selection)
  const views: HeaderViews = {
    ...selection.views,
    hostCommand: (key) => {
      const id = commandId(key)
      return id === undefined ? undefined : { kind: "command", id }
    },
  }
  const select = ({ id, label, select: read }: HeaderReading) => ({ id, label, ...read(views) })
  const values = chosen.map(select)
  return {
    chosen: values.map(({ remarks = [], state, placeholder, ...row }, index): HeaderRow => {
      const stated = [
        ...remarks.filter((remark) => values.findLastIndex((value) => value.remarks?.includes(remark)) === index),
        ...(state !== undefined && values.findIndex((value) => value.state === state) === index ? [state] : []),
      ].join(" · ")
      if (stated !== "") return { ...row, parts: [...row.parts, { text: row.parts.length === 0 ? stated : `· ${stated}` }] }
      if (!selection.editing || row.parts.length > 0 || placeholder === undefined) return row
      return { ...row, parts: [{ text: placeholder, tone: "muted" }] }
    }),
    others: others.map((reading): HeaderRow => {
      const { remarks: _remarks, state: _state, placeholder: _placeholder, ...row } = select(reading)
      return row
    }),
  }
}

/** The value of the Header row in Settings, such as `4 of 8 shown`. */
export function headerChoiceSummary(selection: HeaderSelection): string {
  const { chosen, others } = arrange(selection)
  return `${chosen.length} of ${chosen.length + others.length} shown`
}

/** What the header editor says beside a reading. `fits` is false for a chosen
 *  reading that the header left out at its width (PI-INTERACTION-233). */
export function headerRowWords(row: HeaderRow, fits: boolean): string {
  return row.parts.length > 0 && !fits ? "no room at this width" : row.words
}

/** The one rule for what a header shows (PI-INTERACTION-233): how many of
 *  `widths`, taken from the start, fit in `room`. The first that does not fit
 *  ends the count, also when a later one is narrower. Each width includes its
 *  own spacing, in the unit of `room`. */
export function countThatFit(widths: readonly number[], room: number): number {
  let used = 0
  const stop = widths.findIndex((width) => (used += width) > room)
  return stop === -1 ? widths.length : stop
}
