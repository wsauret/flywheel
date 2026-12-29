import { shownOf } from "../../../../src/protocol/client/runtime/reading/reading.js"
import { createMemo, Show, type JSX } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { cardProfileName } from "../../../../src/protocol/client/chat/new-chat-card.js"

import { pageDomainReader } from "../../client/domains/module-domain-views.js"
import { actionKey } from "../../client/action-key.js"
import { formatRuntimeIdentity } from "../../../../src/protocol/client/runtime/runtime-identity.js"
import { moduleRows } from "../../../../src/protocol/modules.js"
import type { ModuleRow } from "../../../../src/protocol/protocol-module.js"
import { useClient } from "../client-context.js"
import { Icon, ICONS, Mark } from "../controls/icons.js"
import "../../styles/intro-card.css"

/** A "/command to change" affordance: the command is the link, the verb is a
 *  hint, exactly as the terminal card colours them. */
function CommandHint(props: { readonly command: string; readonly verb: string; readonly working?: boolean; readonly onClick: () => void }): JSX.Element {
  return (
    <span class="intro-hint">
      <button class="link" aria-busy={props.working || undefined} onClick={props.onClick}>{props.command}</button> {props.verb}
    </span>
  )
}

/** One module row in the card's grammar: a command action renders as the
 *  kernel's command rows do, a surface action as a hint that opens it, and
 *  anything else as a value with a muted hint. */
function IntroModuleRow(props: { readonly row: ModuleRow; readonly onCommand: (id: string) => void; readonly working: (id: string) => boolean; readonly onSurface: (id: string) => void }): JSX.Element {
  const action = () => props.row.action
  return (
    <>
      <dt>{props.row.label}</dt>
      <dd>
        <span classList={{ "tone-warn": props.row.tone === "warning" }}>{props.row.value}</span>
        <Show when={action()} fallback={<Show when={props.row.hint}>{(hint) => <span class="intro-hint">{hint()}</span>}</Show>}>
          {(current) => current().kind === "command"
            ? <CommandHint command={`/${current().id}`} verb={props.row.hint ?? ""} working={props.working(current().id)} onClick={() => props.onCommand(current().id)} />
            : <button class="intro-hint intro-open" onClick={() => props.onSurface(current().id)}>{props.row.hint ?? "open"}</button>}
        </Show>
      </dd>
    </>
  )
}

export function IntroCard() {
  const client = useClient()
  const notice = () => client.state().update?.releaseNotice
  const key = () => actionKey("dismiss-notice", "release", notice()?.version)
  const dismiss = () => {
    const current = notice()
    if (!current) return
    return client.actions.run(key(), async () => {
      // The panel settings omit the account's release acknowledgement.
      const { config } = await client.connection.query({ type: "configSnapshot" })
      if (notice()?.version !== current.version) return
      const acknowledged = config.values.acknowledgedReleaseVersion
      const result = await client.connection.dispatch({
        type: "config.mutate",
        setting: {
          id: "acknowledgedReleaseVersion",
          expected: acknowledged === undefined ? { kind: "absent" } : { kind: "value", value: acknowledged },
          desired: current.version,
        },
      })
      if ("message" in result) client.report("warning", `Update notice dismissal failed: ${result.message}`)
    })
  }
  return (
    <div class="intro">
      <IntroFacts />
      <Show when={notice()}>{release => (
        <div class="intro-release">
          <div>
            <strong>{release().message}</strong>
            <button class="link" title={release().url} onClick={() => client.actions.openExternal(release().url)}>Release notes</button>
          </div>
          <button class="ghost" title="Dismiss release notice" aria-label="Dismiss release notice" aria-busy={client.actions.working(key()) || undefined} onClick={dismiss}>
            <Icon path={ICONS.close} size={13} />
          </button>
        </div>
      )}</Show>
    </div>
  )
}

function IntroFacts() {
  const client = useClient()
  const identity = () => {
    const { runtimeVersion, runtimeBuildId } = client.state()
    return runtimeVersion === undefined || runtimeBuildId === undefined
      ? undefined
      : formatRuntimeIdentity({ version: runtimeVersion, buildId: runtimeBuildId }, client.state().settings?.showBuild ?? false)
  }
  const rows = createMemo(() => moduleRows("intro", pageDomainReader(client.state), client.state().settings?.moduleIds))
  const profile = createMemo(() => cardProfileName(shownOf(client.state().panelSettings)?.profile))
  const hasFacts = () => profile() !== undefined || rows().length > 0
  return (
    <div classList={{ "intro-card": hasFacts() }}>
      <div class="intro-head">
        <Mark class="intro-mark" />
        <span class="intro-name">Flywheel</span>
        <Show when={identity()}>{(text) => <span class="intro-version">{`(${text()})`}</span>}</Show>
      </div>
      <Show when={hasFacts()}>
        <dl class="intro-facts">
          <Show when={profile()}>
            {(name) => (
              <>
                <dt>profile</dt>
                <dd><span>{name()}</span><CommandHint command="/profile" verb="to change" onClick={() => client.openSheet("profiles", { kind: "pick-profile" })} /></dd>
              </>
            )}
          </Show>
          <Key each={rows()} by="id">
            {(row) => <IntroModuleRow row={row()} onCommand={(id) => client.actions.invokeCommand(id)} working={(id) => client.actions.commandWorking(client.state().sessionId, id)} onSurface={client.openSurface} />}
          </Key>
        </dl>
      </Show>
    </div>
  )
}
