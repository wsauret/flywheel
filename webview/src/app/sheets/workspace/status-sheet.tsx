import { currentOf, hold, IDLE, newerOf, readingOf, shownOf, standsIn, type Held } from "../../../../../src/protocol/runtime/reading.js"
import { contextGaugeCopy } from "../../../../../src/protocol/client/chat/context-compaction.js"
import { Key } from "@solid-primitives/keyed"
import { createMemo, For, onCleanup, onMount, Show, splitProps, type ComponentProps } from "solid-js"
import { autoInstallCopy } from "../../../../../src/protocol/client/runtime/copy/runtime-policy-copy.js"
import { describeUpdateStatus } from "../../../../../src/protocol/client/runtime/copy/update-status-copy.js"

import { pageDomainReader } from "../../../client/domains/module-domain-views.js"
import { moduleRows } from "../../../../../src/protocol/modules.js"
import type { ModuleRow, ModuleRowAction } from "../../../../../src/protocol/protocol-module.js"
import { webModuleEnabled, type WebModuleStatus } from "../../../web-module.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import type { BudgetSummary } from "../../../../../src/protocol/client/host/host-contract.js"
import { formatSpend, sessionStatusMark } from "../../../../../src/protocol/client/format.js"
import type { RuntimeHealth, RuntimeRestartReadiness } from "../../../../../src/protocol/runtime/app-service-types.js"
import { restartReadinessUnknownReason } from "../../../../../src/protocol/client/runtime/copy/service-restart-copy.js"
import { requestServiceRestart, serviceRestartStatus } from "./service-restart.js"
import { runtimeFaultCopy } from "../../../../../src/protocol/client/runtime/copy/runtime-fault-copy.js"
import { actionKey } from "../../../client/action-key.js"
import { sessionNoun, summaryOf } from "../../../client/session/view-state.js"
import { useClient } from "../../client-context.js"
import { ReadingView, SheetRow } from "../sheet.js"
import { Icon, ICONS } from "../../controls/icons.js"
import type { WorkspacePlace } from "../../screens/workspace-navigation.js"
import { WorkspaceSurface } from "./workspace-surface.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

/** What the runtime knows about itself, in one place.
 *
 *  These are unrelated reads (this session, updates, and
 *  every module's own report) that share one property: a person
 *  goes looking for them only when something seems off. So they are one list
 *  that answers "what is the state of things", with the row that has a problem
 *  saying so, and the action that fixes it attached to that row. */
export function StatusSheet(props: { readonly place?: WorkspacePlace } = {}) {
  const client = useClient()
  const state = client.state
  const runtime = createMemo(() => runtimeReading(state().health))
  const selected = () => state().sessionId
  const summary = createMemo(() => summaryOf(state(), selected()))
  const detail = createReading(client.connection, () => {
    const sessionId = selected()
    return sessionId === undefined ? undefined : { key: sessionId, read: async () => (await client.connection.query({ type: "sessionDetail", sessionId })).view }
  })
  const selectedDetail = () => currentOf(detail.held())?.value
  const question = new AbortController()
  onCleanup(() => question.abort())
  const reporting = createMemo(() => client.modules.filter((module) => module.status !== undefined && webModuleEnabled(module.id, state().settings?.moduleIds)), undefined, {
    equals: (before, after) => before.length === after.length && before.every((module, index) => module === after[index]),
  })
  const runAction = (action: ModuleRowAction) => {
    if (!props.place?.docked) client.closeSheet()
    if (action.kind === "command") client.actions.invokeCommand(action.id)
    else client.openSurface(action.id)
  }

  const action = createMemo(() => serviceRestartStatus(client))
  // While a restart runs, the row says so, and the service that answers after it is another one.
  const readiness = createReading<RuntimeRestartReadiness>(client.connection, () => ({ key: "service", read: action().working ? undefined : () => client.connection.query({ type: "restartReadiness" }) }))
  const restart = createMemo(() => restartReading(readiness.held(), action()))
  const updates = () => {
    const update = state().update
    return update ? describeUpdateStatus(update.status) : ""
  }
  const automatic = () => {
    const policy = state().update?.autoInstall
    return policy ? autoInstallCopy(policy).summary : ""
  }

  // The page holds the selected session's totals. Its detail only says that they could not be read, so the rows stay
  // while it is read, and say that the totals load until they are here.
  const scopedBudget = createMemo<BudgetSummary | undefined>(() => {
    if (selected() === undefined || selectedDetail()?.budget === null) return undefined
    const unread = selectedDetail() === undefined && detail.held().kind !== "failed"
    return state().budget ?? (unread ? { totalsLoading: true, compactionThreshold: undefined } : undefined)
  })
  const sessionRows = () => ({
    id: selected(), noun: sessionNoun(summary()?.kind), mark: sessionStatusMark(selectedDetail()?.source, summary()?.working, state().activity),
    budget: scopedBudget(), cwd: state().executionCwd !== state().projectRoot ? state().executionCwd : undefined,
    model: currentOf(state().seat)?.value.seatModel,
  })
  // Only keep the rows together if a seat stands in. On first open or failure the known rows can already answer.
  const sessionReading = createMemo<Held<ReturnType<typeof sessionRows>>>((previous) => {
    const seat = state().seat
    const scope = selected() ?? "defaults"
    const answer = readingOf(seat)
    if (standsIn(seat) && answer.kind !== "ready" && previous.kind === "ready" && selected() !== undefined) return hold(previous, scope, answer)
    return hold(previous, scope, { kind: "ready", value: sessionRows(), newer: answer.kind === "ready" ? answer.newer : answer })
  }, IDLE)
  // The mark stands beside each row's name, where it comes and goes without
  // wrapping the numbers onto another line and moving the rows below.
  const updating = () => { const budget = shownOf(sessionReading())?.budget; return budget?.totalsLoading === false && budget.totalsUpdating === true }

  return (
    <WorkspaceSurface title={KERNEL_COMMAND_NAMES.status} place={props.place} onClose={client.closeSheet}>
        <ReadingView of={sessionReading()} what="the session model" onRetry={() => { void client.actions.rereadShown() }}>{(rows) => <>
          <div class="sheet-section">{`This ${rows().noun}`}</div>
          <Show when={rows().id} fallback={<SheetRow label="No session selected" />}>
            {(sessionId) => (
              <StatusRow label="ID" mark={rows().mark} value={sessionId()} copy />
            )}
          </Show>
          <StatusRow label="Model" value={rows().model} mark={state().seat.kind === "failed" ? "unavailable" : undefined}
            disabled={!currentOf(state().seat)} onClick={() => client.openSheet("model")} />
          <StatusRow label="Models for other roles" onClick={() => client.openSheet("models")} />
          <Show when={rows().budget}>
            {(budget) => <>
              <StatusRow label="Context" mark={updating() ? "updating" : undefined} value={contextReading(budget())} valueBusy={budget().totalsLoading} />
              <StatusRow label="Spend" mark={updating() ? "updating" : undefined} value={formatSpend(budget())} valueBusy={budget().totalsLoading} />
            </>}
          </Show>
          <Show when={rows().cwd}>{(cwd) => <StatusRow label="Working directory" detail={cwd()} copy />}</Show>
        </>}</ReadingView>

        <div class="sheet-section">Project</div>
        <StatusRow label="Sessions" value={`${state().sessions.filter((session) => session.active).length} open · ${state().sessions.length} total`} onClick={() => client.openSheet("sessions")} />
        <Show when={state().projectRoot}>{(root) => <StatusRow copy label="Project root" detail={root()} />}</Show>
        <Key each={moduleRows("status", pageDomainReader(state), state().settings?.moduleIds)} by="id">{(row) => <ModuleStatusRow row={row()} onAction={runAction} />}</Key>
        <For each={reporting()}>{(module) => <Show when={module.status}>{(status) => <ModuleStatusRows status={status()} onAction={runAction} />}</Show>}</For>

        <div class="sheet-section">Application</div>
        {/* Reserve both readings before the update and readiness arrive. */}
        <StatusRow
          label="Updates"
          value={updates()}
          detail={automatic()}
          detailClass="sheet-row-auto-update"
          onClick={() => client.openSheet("settings")}
        />
        <StatusRow
          label="Restart"
          detail={restart().detail}
          detailClass={restart().tone === "warn" ? "sheet-row-restart tone-warn" : "sheet-row-restart"}
          disabled={restart().disabled}
          working={restart().working}
          onClick={() => requestServiceRestart(client, question.signal)}
        />
        {/* One version: the runtime serves this client and refuses any other build. */}
        <Show when={state().runtimeVersion}>{(version) => <StatusRow copy label="Version" value={`Flywheel ${version()}`} />}</Show>
        <StatusRow label="Connection" value={runtime().tone === "ok" ? runtime().value : undefined} detail={runtime().tone === "ok" ? undefined : runtime().value} tone={runtime().tone} copy={runtime().tone !== "ok"}>
          <Show when={runtime().reconnect}>
            <button class="secondary" aria-busy={client.actions.working(actionKey("reconnect")) || undefined} onClick={() => client.actions.reconnect()}>Reconnect</button>
          </Show>
        </StatusRow>
        <Show when={shownOf(sessionReading())?.id}>
          {(sessionId) => <StatusRow copy label="Debug" detail={`flywheel events search --session ${sessionId()} --errors`} />}
        </Show>
    </WorkspaceSurface>
  )
}

/** What one module's status query answers. Each module reads on its own, so a module that turns on or off, or that
 *  fails, changes no row of another. */
function ModuleStatusRows(props: { readonly status: WebModuleStatus; readonly onAction: (action: ModuleRowAction) => void }) {
  const client = useClient()
  const scope = () => {
    if ("refresh" in props.status) return "workspace"
    const auth = readingOf(client.state().authStatus)
    return `${client.state().sessionId ?? ""}/${auth.kind === "ready" ? auth.value.auth.profile.id : ""}`
  }
  const reading = createReading<readonly ModuleRow[]>(client.connection, () => {
    const { status } = props
    if ("refresh" in status) return { key: scope(), read: async () => { await status.refresh(client.connection); return [] } }
    const { sessionId, authStatus } = client.state()
    const auth = readingOf(authStatus)
    return {
      key: scope(),
      // The rows wait for the profile of a new session, or its answer would start a second read. A profile that cannot
      // be read holds nothing back.
      read: auth.kind === "reading" || auth.kind === "delayed" ? undefined : () => status.rows(client.connection, sessionId),
    }
  })
  // A refresh answers no rows, so only its failure takes a line.
  const shown = (): Held<readonly ModuleRow[]> => {
    const held = reading.held()
    return "refresh" in props.status && (held.kind === "reading" || held.kind === "delayed") ? IDLE : held
  }
  const remarks = () => shown().kind !== "ready" && shown().kind !== "idle"
  // A different scope's failure takes the exact space of the rows it replaces, including wrapped values.
  const rememberHeight = (region: HTMLDivElement) => onMount(() => {
    if ("refresh" in props.status) return
    const observer = new (region.ownerDocument.defaultView!).ResizeObserver(entries => {
      for (const entry of entries) {
        if (shown().kind === "ready" && entry.contentRect.height > 0) region.style.setProperty("--status-rows-height", `${entry.contentRect.height}px`)
      }
    })
    observer.observe(region)
    onCleanup(() => observer.disconnect())
  })
  return (
    <div ref={rememberHeight} class="status-module" classList={{ "sheet-row": remarks() }}>
      <ReadingView of={shown()} what={props.status.what} remark="sheet-row-detail" onRetry={() => { void reading.refresh() }}>{(rows) =>
        <Key each={rows()} by="id">{(row) => <ModuleStatusRow row={row()} waiting={standsIn(shown())} onAction={props.onAction} />}</Key>
      }</ReadingView>
    </div>
  )
}

/** A row of another session or profile stands in until its own answers, and its action waits (PI-INTERACTION-298). */
function ModuleStatusRow(props: { readonly row: ModuleRow; readonly waiting?: boolean; readonly onAction: (action: ModuleRowAction) => void }) {
  return (
    <StatusRow label={props.row.label} value={props.row.value} detail={props.row.hint} tone={props.row.tone === "warning" ? "warn" : undefined} disabled={props.waiting}
      onClick={props.row.action && (() => { const { action } = props.row; if (action && !props.waiting) props.onAction(action) })} />
  )
}
type StatusRowProps = Omit<ComponentProps<typeof SheetRow>, "label" | "value" | "detail"> & {
  readonly label: string
  readonly value?: string
  readonly detail?: string
  readonly detailClass?: string
  readonly copy?: boolean
}

/** Keep Copy outside the row button so it never invokes the row's action. */
function StatusRow(props: StatusRowProps) {
  const client = useClient()
  const [reading, row] = splitProps(props, ["value", "detail", "detailClass", "copy"])
  const copy = async () => {
    const write = client.host.capabilities.writeClipboardText
    if (!write) return client.report("warning", "Clipboard access is not available.")
    try {
      await write(reading.value ?? reading.detail ?? "")
      client.report("info", "Copied.")
    } catch (cause) {
      client.report("warning", `Could not copy: ${describeFailure(cause)}`)
    }
  }
  return (
    <div class="status-reading">
      <SheetRow {...row}
        value={reading.value === undefined ? undefined : <span>{reading.value}</span>}
        detail={reading.detailClass ? <span class={reading.detailClass}>{reading.detail}</span> : reading.detail}
      />
      <Show when={reading.copy}>
        <button type="button" class="ghost" aria-label={`Copy ${props.label}`} title={`Copy ${props.label}`} onClick={copy}>
          <Icon path={ICONS.copy} size={15} />
        </button>
      </Show>
    </div>
  )
}

/** The runtime row. Its tone follows the one runtime notice, so a lost
 *  runtime and a failed recovery read as the same fault and a restart as a
 *  warning. Only a runtime that does not answer offers a reconnect; a
 *  runtime that answers while its background service keeps stopping soon
 *  after it starts, while it restarts the project's process, or after it
 *  could not restore its sessions, says so with nothing to click. */
interface RuntimeReading {
  readonly value: string
  readonly tone: "ok" | "warn" | "error"
  /** Only a runtime that does not answer can be reconnected to. */
  readonly reconnect: boolean
}

function runtimeReading(health: RuntimeHealth): RuntimeReading {
  if (health.kind === "healthy") return { value: "Working", tone: "ok", reconnect: false }
  const problem = runtimeFaultCopy(health)
  const tone = problem.tone === "fault" ? "error" : "warn"
  return { value: problem.title, tone, reconnect: health.kind === "faulted" }
}

/** The Restart row, which is always there, and its status line, which
 *  always holds one sentence, so a state change only rewrites that
 *  sentence. A service that nothing would start again, and a
 *  readiness that could not be read, make it unavailable with the reason. */
interface RestartReading {
  readonly detail: string
  readonly tone?: "warn"
  readonly working: boolean
  readonly disabled: boolean
}

function restartReading(held: Held<RuntimeRestartReadiness>, { working, notice }: ReturnType<typeof serviceRestartStatus>): RestartReading {
  if (working) return { detail: notice?.kind === "restarting" ? notice.message : "Checking restart readiness…", working: true, disabled: true }
  const latest = newerOf(held) ?? held
  if (latest.kind === "failed") return { detail: restartReadinessUnknownReason(describeFailure(latest.cause)), working: false, disabled: true }
  const readiness = shownOf(held)
  if (readiness?.kind === "unavailable") return { detail: readiness.reason, working: false, disabled: true }
  if (notice?.kind === "failed") return { detail: `Could not restart: ${notice.reason}`, tone: "warn", working: false, disabled: false }
  if (readiness === undefined) return { detail: "Checking restart readiness…", working: false, disabled: true }
  return { detail: "Restarts the background service. Every client reconnects on its own.", working: false, disabled: false }
}

function contextReading(budget: BudgetSummary): string {
  if (budget.totalsLoading) return "totals loading"
  return contextGaugeCopy(budget).status
}
