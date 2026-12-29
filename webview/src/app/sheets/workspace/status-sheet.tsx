import { currentOf, shownOf } from "../../../../../src/protocol/client/runtime/reading/reading.js"
import { contextGaugeCopy } from "../../../../../src/protocol/client/chat/context-compaction.js"
import { Key } from "@solid-primitives/keyed"
import { createMemo, createResource, onCleanup, Show, splitProps, type ComponentProps } from "solid-js"
import { autoInstallCopy } from "../../../../../src/protocol/client/runtime/copy/runtime-policy-copy.js"
import { describeUpdateStatus } from "../../../../../src/protocol/client/runtime/copy/update-status-copy.js"

import { readModuleStatusRows, sameModuleStatusScope, type ModuleStatusScope } from "../../../../../src/protocol/client/modules/module-status.js"
import { pageDomainReader } from "../../../client/domains/module-domain-views.js"
import { moduleRows } from "../../../../../src/protocol/modules.js"
import type { ModuleRowAction } from "../../../../../src/protocol/protocol-module.js"
import type { WebModule } from "../../../web-module.js"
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
import { SheetRow } from "../sheet.js"
import { Icon, ICONS } from "../../controls/icons.js"
import { WorkspaceSurface } from "./workspace-surface.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

/** What the runtime knows about itself, in one place.
 *
 *  These are unrelated reads (this session, updates, and
 *  every module's own report) that share one property: a person
 *  goes looking for them only when something seems off. So they are one list
 *  that answers "what is the state of things", with the row that has a problem
 *  saying so, and the action that fixes it attached to that row. */
export function StatusSheet(props: { readonly docked?: boolean; readonly onClose?: () => void; readonly onBack?: (() => void) | undefined } = {}) {
  const client = useClient()
  const state = client.state
  const runtime = createMemo(() => runtimeReading(state().health))
  const readRestartReadiness = async (): Promise<RestartReadinessRead> => client.connection.query({ type: "restartReadiness" })
    .then((readiness) => ({ kind: "read" as const, readiness }), (cause: unknown) => ({ kind: "failed" as const, cause: describeFailure(cause) }))
  const selected = () => state().sessionId
  const summary = createMemo(() => summaryOf(state(), selected()))
  const [detail] = createResource(selected, (sessionId) =>
    client.connection.query({ type: "sessionDetail", sessionId }).then((result) => result.view, () => undefined))
  const selectedDetail = () => detail()?.id === selected() ? detail() : undefined
  const statusScope = createMemo<ModuleStatusScope, undefined>(() => ({ sessionId: state().sessionId, profileId: currentOf(state().authStatus)?.value.auth.profile.id, moduleIds: state().settings?.moduleIds ?? client.modules.map((module) => module.id) }), undefined, { equals: sameModuleStatusScope })
  let generation = 0
  let mounted = true
  const question = new AbortController()
  onCleanup(() => { mounted = false; generation += 1; question.abort() })
  const [queriedRows] = createResource(statusScope, async (scope) => {
    const request = ++generation
    const rows = await readModuleStatusRows(client.modules, scope, (module: WebModule, sessionId) => module.status?.(client.connection, sessionId), (module, error) => {
      if (mounted && request === generation && statusScope() === scope) client.report("warning", `The ${module.id} module could not read its status: ${describeFailure(error)}`)
    }, () => state().health.kind !== "faulted")
    return { scope, rows }
  })
  const rows = () => {
    const result = queriedRows()
    return [...moduleRows("status", pageDomainReader(state), state().settings?.moduleIds), ...(!queriedRows.loading && result?.scope === statusScope() ? result.rows : [])]
  }
  const runAction = (action: ModuleRowAction) => {
    if (!props.docked) client.closeSheet()
    if (action.kind === "command") client.actions.invokeCommand(action.id)
    else client.openSurface(action.id)
  }

  const action = createMemo(() => serviceRestartStatus(client))
  const [readiness] = createResource(() => !action().working, readRestartReadiness)
  const restart = createMemo(() => restartReading(readiness(), action()))
  const updates = () => {
    const update = state().update
    return update ? describeUpdateStatus(update.status) : ""
  }
  const automatic = () => {
    const policy = state().update?.autoInstall
    return policy ? autoInstallCopy(policy).summary : ""
  }

  const scopedBudget = createMemo(() => {
    const detailBudget = selectedDetail()?.budget
    return detailBudget === undefined || detailBudget === null ? detailBudget : state().budget
  })
  const sessionState = () => sessionStatusMark(selectedDetail()?.source, summary()?.working, state().activity)
  // The mark stands beside each row's name, where it comes and goes without
  // wrapping the numbers onto another line and moving the rows below.
  const updating = () => { const budget = scopedBudget(); return budget?.totalsLoading === false && budget.totalsUpdating === true }

  return (
    <WorkspaceSurface title={KERNEL_COMMAND_NAMES.status} docked={props.docked} onClose={props.onClose ?? client.closeSheet}
      tools={<Show when={props.onBack}>{back => <button class="ghost-text" onClick={() => back()()}>Back to Settings</button>}</Show>}>
        <div class="sheet-section">{`This ${sessionNoun(summary()?.kind)}`}</div>
        <Show when={state().sessionId} fallback={<SheetRow label="No session selected" />}>
          {(sessionId) => (
            <StatusRow label="ID" mark={sessionState()} value={sessionId()} copy />
          )}
        </Show>
        <Show when={shownOf(state().seat)?.seatModel}>{(model) => <StatusRow label="Model" value={model()} onClick={() => client.openSheet("model")} />}</Show>
        <StatusRow label="Models for other roles" onClick={() => client.openSheet("models")} />
        <Show when={scopedBudget()}>
          {(budget) => <>
            <StatusRow label="Context" mark={updating() ? "updating" : undefined} value={contextReading(budget())} valueBusy={budget().totalsLoading} />
            <StatusRow label="Spend" mark={updating() ? "updating" : undefined} value={formatSpend(budget())} valueBusy={budget().totalsLoading} />
          </>}
        </Show>
        <Show when={state().executionCwd !== state().projectRoot && state().executionCwd}>{(cwd) => <StatusRow label="Working directory" detail={cwd()} copy />}</Show>

        <div class="sheet-section">Project</div>
        <StatusRow label="Sessions" value={`${state().sessions.filter((session) => session.active).length} open · ${state().sessions.length} total`} onClick={() => client.openSheet("sessions")} />
        <Show when={state().projectRoot}>{(root) => <StatusRow copy label="Project root" detail={root()} />}</Show>
        <Key each={rows()} by="id">{(row) => (
          <StatusRow label={row().label} value={row().value} detail={row().hint} tone={row().tone === "warning" ? "warn" : undefined}
            onClick={row().action && (() => { const current = row().action; if (current) runAction(current) })} />
        )}</Key>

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
        <Show when={state().sessionId}>
          {(sessionId) => <StatusRow copy label="Debug" detail={`flywheel events search --session ${sessionId()} --errors`} />}
        </Show>
    </WorkspaceSurface>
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

/** The restart readiness as the sheet read it, or why it could not. */
type RestartReadinessRead =
  | { readonly kind: "read"; readonly readiness: RuntimeRestartReadiness }
  | { readonly kind: "failed"; readonly cause: string }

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

function restartReading(read: RestartReadinessRead | undefined, { working, notice }: ReturnType<typeof serviceRestartStatus>): RestartReading {
  if (working) return { detail: notice?.kind === "restarting" ? notice.message : "Checking restart readiness…", working: true, disabled: true }
  if (read?.kind === "failed") return { detail: restartReadinessUnknownReason(read.cause), working: false, disabled: true }
  if (read?.readiness.kind === "unavailable") return { detail: read.readiness.reason, working: false, disabled: true }
  if (notice?.kind === "failed") return { detail: `Could not restart: ${notice.reason}`, tone: "warn", working: false, disabled: false }
  if (!read) return { detail: "Checking restart readiness…", working: false, disabled: true }
  return { detail: "Restarts the background service. Every client reconnects on its own.", working: false, disabled: false }
}

function contextReading(budget: BudgetSummary): string {
  if (budget.totalsLoading) return "totals loading"
  return contextGaugeCopy(budget).status
}
