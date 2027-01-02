/** @jsxImportSource @opentui/solid */

import { createComponent, createEffect, createMemo, createSignal, ErrorBoundary, on, onCleanup, Show, type Accessor, type JSX } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { AttachedRuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import { explainedByConnection } from "../../../protocol/client/runtime/connection-failures.js"
import { moduleComposerStatus, moduleRows } from "../../../protocol/modules.js"
import type { ModuleComposerStatus, ModuleRow, ModuleSettingsRow } from "../../../protocol/protocol-module.js"
import { createLazyTuiView } from "../../components/lazy-tui-view.js"
import type { ListModalKeyEvent } from "../../components/modal/select/modal-list-keys.js"
import { READING_RETRY_HOTKEY } from "../../components/modal/reading-retry.js"
import type { FrameReading } from "../../components/modal/reading-view.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import type { ModalContext, ModalHandle } from "../../components/modal-stack.js"
import type { ToastInput } from "../../context/toast.js"
import type { StatusRow } from "../../modals/status-modal-types.js"
import type { TuiComponentSurface, TuiControllerHost, TuiModule, TuiNavigation, TuiPresenceProps, TuiSurface, TuiSurfaceHost, TuiTranscriptInset, TuiTranscriptInsetHost } from "../../tui-module.js"
import { createDomainReader, type ModuleDomainIntakes } from "../state/domains/create-module-domain-intakes.js"
import { createReading } from "../state/domains/create-reading.js"
import { createLazyController } from "./lazy-controller.js"
import { currentOf, type Held, offersRetry, shownOf, standsIn } from "../../../protocol/runtime/reading.js"
import type { SurfaceRequest } from "../../commands/command-surfaces.js"

const log = Log.create({ service: "module-slots" })

interface ModuleSlotDeps {
  readonly modules: readonly TuiModule[]
  readonly intakes: ModuleDomainIntakes
  readonly foregroundId: Accessor<string | undefined>
  readonly modal: Pick<ModalContext, "replace" | "push" | "stack">
  readonly sessionTitle: (id: string) => string
  readonly showToast: (toast: ToastInput) => void
  readonly client: Pick<AttachedRuntimeClient, "query" | "dispatch" | "onLane">
  /** The published module selection; undefined until the runtime publishes one. */
  readonly enabled: Accessor<readonly TuiModule["id"][] | undefined>
  /** Whether the runtime answers this terminal now; a held module view reads
   *  as current only while it does. */
  readonly answering: Accessor<boolean>
  readonly auth: TuiControllerHost["auth"]
  readonly contextTokens: TuiControllerHost["contextTokens"]
  readonly projectRoot: Accessor<string>
  readonly navigate: TuiNavigation
  /** Where an inset of the transcript leads. */
  readonly transcript: Pick<TuiTranscriptInsetHost, "openEntry" | "openTarget">
  readonly clipboard: TuiControllerHost["clipboard"]
  readonly runtimeOpensBrowser: boolean
  readonly appVersion: string
  readonly settings: TuiPresenceProps["settings"]
}

/** What the modules add to an open Status. */
interface ModuleStatus {
  /** In registry order: the rows that the runtime publishes, then the rows that a module reads. */
  readonly rows: Accessor<readonly StatusRow[]>
  /** The reading that the frame's border speaks for: a failed one before one that runs. */
  readonly reading: Accessor<FrameReading | undefined>
  /** Reads again what could not be read. */
  readonly retry: () => void
}

export interface ModuleSlots {
  readonly agentRows: (sessionId: string) => ReturnType<NonNullable<TuiModule["agentRows"]>>
  /** The rows every module contributes to the welcome card and Settings,
   *  for the foreground session, in registry order. */
  readonly composerStatus: Accessor<readonly ModuleComposerStatus[]>
  readonly runShell: Accessor<TuiModule["runShell"]>
  readonly introRows: Accessor<readonly ModuleRow[]>
  readonly settingsRows: Accessor<readonly ModuleSettingsRow[]>
  /** Follows the status of every enabled module for the foreground session and its profile while `open` holds. It reads
   *  nothing while Status is closed. The caller's owner disposes it. */
  readonly followStatus: (open: Accessor<boolean>) => ModuleStatus
  /** The strip of every module that is on, for one session, in registry order. */
  readonly Strips: (props: { readonly sessionId: string; readonly width: Accessor<number> }) => JSX.Element
  /** What stands in the transcript of the session in front: the first module's inset that shows, in registry order. */
  readonly transcriptInset: TuiTranscriptInset
  /** One opener per surface id. Controllers recheck optional presentation
   *  intent after loading and receive the opening command's argument. Each
   *  opener answers whether the surface accepted the opening. */
  readonly surfaces: ReadonlyMap<string, (request?: SurfaceRequest) => boolean | Promise<boolean>>
}

/** The terminal's one slot host (ARCH-PROTOCOL-034). It renders every registered
 *  module's strips and surfaces, runs every presence hook once, and reads
 *  every module's rows from one `DomainReader` over the intakes, and it names
 *  no module. A render failure in one module's slot is contained to that slot
 *  and reported once, so a broken module never takes the composer with it. */
export function createModuleSlots(deps: ModuleSlotDeps): ModuleSlots {
  const foreground = createDomainReader(deps.intakes, deps.foregroundId, deps.answering)
  const composerStatus = createMemo(() => moduleComposerStatus(foreground, deps.enabled()))
  const runShell = () => deps.modules.find(module => module.runShell && deps.enabled()?.includes(module.id))?.runShell
  const introRows = createMemo(() => moduleRows("intro", foreground, deps.enabled()))
  const settingsRows = createMemo(() => moduleRows("settings", foreground, deps.enabled()))
  // Until the runtime publishes a selection, every module counts as enabled.
  const enabled = (module: TuiModule): boolean => deps.enabled()?.includes(module.id) ?? true

  const insets = deps.modules.flatMap((module) => module.transcriptInset
    ? [{ module, inset: module.transcriptInset({ ...deps.transcript, sessionId: deps.foregroundId, read: foreground, client: deps.client, showToast: deps.showToast }) }] : [])
  const shownInset = createMemo(() => insets.find(({ module, inset }) => enabled(module) && inset.place() !== undefined))
  const transcriptInset: TuiTranscriptInset = {
    place: () => shownInset()?.inset.place(),
    dismiss: () => shownInset()?.inset.dismiss() ?? false,
    View: () => (
      <Show when={shownInset()} keyed>
        {({ module, inset }) => <ErrorBoundary fallback={(error: unknown) => { contain(module, "transcript inset", error); return null }}>{createComponent(inset.View, {})}</ErrorBoundary>}
      </Show>
    ),
  }

  function agentRows(sessionId: string) {
    const read = createDomainReader(deps.intakes, () => sessionId, deps.answering)
    return deps.modules.flatMap((module) => {
      if (!module.agentRows || !enabled(module)) return []
      return module.agentRows({
        sessionId, read, sessionTitle: deps.sessionTitle, modal: deps.modal, client: deps.client, showToast: deps.showToast,
        available: () => enabled(module) && deps.answering(),
      })
    })
  }

  function followStatus(open: Accessor<boolean>): ModuleStatus {
    // The read waits for the auth of a new session, so one change of session starts one read. An auth that cannot be
    // read holds no row back.
    const scope = createMemo(() => {
      const [sessionId, auth] = [deps.foregroundId(), deps.auth()]
      const profileId = currentOf(auth)?.value.profile.id
      return { sessionId, key: JSON.stringify([sessionId, profileId]), known: profileId !== undefined || auth.kind === "failed" }
    })
    const readings = deps.modules.flatMap((module) => {
      const { status } = module
      if (status === undefined) return []
      const read = async (sessionId: string | undefined): Promise<readonly ModuleRow[]> => {
        try {
          return await status({ client: deps.client, foregroundId: () => sessionId })
        } catch (error) {
          if (!explainedByConnection(error)) recordFailure(module, "status", error)
          throw error
        }
      }
      const reading = createReading(deps.client, () => {
        if (!open() || !enabled(module)) return undefined
        return { key: scope().key, read: scope().known ? () => read(scope().sessionId) : undefined }
      })
      return [{ ...reading, what: `the ${module.id} status` }]
    })
    const rows = createMemo<readonly StatusRow[]>(() => [
      ...moduleRows("status", foreground, deps.enabled()),
      ...readings.flatMap(({ held }) => (shownOf(held()) ?? []).map((row) => standsIn(held()) ? { ...row, waits: true } : row)),
    ])
    const reading = createMemo<FrameReading | undefined>(() => {
      const unsettled = readings.flatMap(({ held, what }) => settled(held()) ? [] : [{ of: held(), what, retryHotkey: READING_RETRY_HOTKEY }])
      return unsettled.find(({ of }) => offersRetry(of)) ?? unsettled[0]
    })
    return { rows, reading, retry: () => { for (const { held, refresh } of readings) if (offersRetry(held())) void refresh() } }
  }

  function recordFailure(module: TuiModule, slot: string, error: unknown): void {
    log.error("module slot render failed", { module: module.id, slot, error: errorMessage(error) })
  }

  function contain(module: TuiModule, slot: string, error: unknown): void {
    recordFailure(module, slot, error)
    deps.showToast({ message: `The ${module.id} module could not render its ${slot}: ${errorMessage(error)}`, variant: "error" })
  }

  for (const module of deps.modules) {
    try {
      module.present?.({ read: foreground, showToast: deps.showToast, enabled: () => deps.enabled()?.includes(module.id), settings: deps.settings })
    } catch (error) {
      contain(module, "presence", error)
    }
  }

  const surfaces = new Map(deps.modules.flatMap((module) => (module.surfaces ?? []).map((surface) => [surface.id, createSurfaceOpener(module, surface)] as const)))
  const openSurface = (id: string): void => { surfaces.get(id)?.() }

  function createSurfaceOpener(module: TuiModule, surface: TuiSurface): (request?: SurfaceRequest) => boolean | Promise<boolean> {
    if ("loadController" in surface) return controlledSurfaceOpener(module, surface)
    return componentSurfaceOpener(module, surface)
  }

  function controlledSurfaceOpener(module: TuiModule, surface: Extract<TuiSurface, { readonly loadController: unknown }>): (request?: SurfaceRequest) => boolean | Promise<boolean> {
    const controller = createLazyController(() => surface.loadController(), (create) => create({ enabled: () => enabled(module), modal: deps.modal, client: deps.client, onLane: deps.client.onLane, foregroundId: deps.foregroundId, contextTokens: deps.contextTokens, auth: deps.auth, read: foreground, projectRoot: deps.projectRoot, showToast: deps.showToast, navigate: deps.navigate, clipboard: deps.clipboard, runtimeOpensBrowser: deps.runtimeOpensBrowser, appVersion: deps.appVersion }))
    // The latest opening that waits for the controller. A later one replaces
    // it, and the replaced one settles as accepted: the person moved on.
    let pendingPresentation: { readonly request: SurfaceRequest; readonly settle: (accepted: boolean) => void } | undefined
    const settlePending = (accepted: boolean): void => { pendingPresentation?.settle(accepted); pendingPresentation = undefined }
    createEffect(on(() => enabled(module), (active) => { if (!active) { controller.clear(); settlePending(false) } }))
    onCleanup(() => settlePending(false))
    const present = async (opener: NonNullable<ReturnType<typeof controller.current>>, request: SurfaceRequest): Promise<boolean> =>
      !request.isCurrent || request.isCurrent() ? (await opener(request.argument, request.push)) !== false : true
    return (presentation = {}) => {
      if (!enabled(module)) return false
      const open = controller.current()
      if (open) return present(open, presentation)
      const accepted = Promise.withResolvers<boolean>()
      // Only the first waiting opening follows the load; a later one takes its place.
      const following = pendingPresentation !== undefined
      pendingPresentation?.settle(true)
      pendingPresentation = { request: presentation, settle: accepted.resolve }
      if (!following) {
        void controller.load().then(async (opened) => {
          const current = pendingPresentation
          if (opened === undefined || current === undefined) return
          pendingPresentation = undefined
          current.settle(await present(opened, current.request))
        }).catch((error: unknown) => {
          contain(module, surface.id, error)
          settlePending(false)
        })
      }
      return accepted.promise
    }
  }

  function componentSurfaceOpener(module: TuiModule, surface: TuiComponentSurface): () => boolean {
    const [sessionId, setSessionId] = createSignal<string | undefined>()
    const scroll = createModalScrollController()
    // The reader follows the session captured at open, so the surface and its
    // key handler read one session's views for the whole time it is up.
    const read = createDomainReader(deps.intakes, sessionId, deps.answering)
    let handle: ModalHandle | undefined
    const close = (): void => {
      handle?.close()
      handle = undefined
      setSessionId(undefined)
    }
    const host: TuiSurfaceHost = { read, client: deps.client, navigate: deps.navigate, showToast: deps.showToast, scroll, close }
    const onKey = surfaceKeys(surface, host)
    const View = createLazyTuiView(surface.title, surface.load, (error) => {
      contain(module, surface.title, error)
      // The failure lands mid-paint of the modal itself; the stack changes on the next tick.
      queueMicrotask(close)
      return null
    })
    // The surface shows the session that was in front when it opened and
    // closes when the foreground moves, so it never shows another session's rows.
    function open(): void {
      const id = deps.foregroundId()
      if (id === undefined || !enabled(module)) return
      close()
      scroll.reset()
      setSessionId(id)
      handle = deps.modal.replace(() => createComponent(View, { sessionId: id, read, client: deps.client, navigate: deps.navigate, showToast: deps.showToast, scroll, width: surface.width, controls: surface.controls, onClose: close }), {
        onKey,
        onClose: () => { scroll.detach(); setSessionId(undefined) },
      })
    }
    createEffect(on(deps.foregroundId, (current) => {
      const captured = sessionId()
      if (captured !== undefined && current !== captured) close()
    }, { defer: true }))
    createEffect(on(() => enabled(module), (active) => { if (!active) close() }))
    onCleanup(close)
    return () => { open(); return true }
  }

  function Strips(props: { readonly sessionId: string; readonly width: Accessor<number> }): JSX.Element {
    return deps.modules.flatMap((module) => {
      const strip = module.strip
      if (!strip) return []
      const read = createDomainReader(deps.intakes, () => props.sessionId, deps.answering)
      return [(
        <Show when={enabled(module)}>
          <ErrorBoundary fallback={(error: unknown) => { contain(module, "strip", error); return null }}>
            {createComponent(strip, { sessionId: props.sessionId, read, width: props.width, openSurface })}
          </ErrorBoundary>
        </Show>
      )]
    })
  }

  return { composerStatus, runShell, introRows, settingsRows, agentRows, followStatus, Strips, transcriptInset, surfaces }
}

function settled(held: Held<unknown>): boolean {
  return held.kind === "idle" || (held.kind === "ready" && held.newer === undefined)
}

/** The keys every surface answers: the surface's own handler first, then
 *  scroll and close. Exported so the vocabulary is testable without a modal. */
export function surfaceKeys(surface: TuiComponentSurface, host: TuiSurfaceHost): (event: ListModalKeyEvent) => void {
  return (event) => {
    if (surface.onKey?.(event, host)) return
    const key = event.name.toLowerCase()
    if (key === "escape" || key === "q") {
      event.preventDefault?.()
      host.close()
      return
    }
    if (key === "up" || key === "k" || key === "down" || key === "j") {
      event.preventDefault?.()
      host.scroll.scrollBy(key === "up" || key === "k" ? -1 : 1)
      return
    }
    if (key === "pageup" || key === "u" || key === "pagedown" || key === "d") {
      event.preventDefault?.()
      host.scroll.pageBy(key === "pageup" || key === "u" ? -1 : 1)
      return
    }
    if (key === "g") {
      event.preventDefault?.()
      // The scrollbox clamps the row target, so the largest safe integer is "bottom".
      host.scroll.scrollTo(event.shift === true || event.sequence === "G" ? Number.MAX_SAFE_INTEGER : 0)
    }
  }
}
