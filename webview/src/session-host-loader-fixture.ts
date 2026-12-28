import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

import type { RuntimeConnection } from "../../src/protocol/client/runtime/connection.js"
import type { ClientHandle, ClientHost } from "./host.js"
import { importBuiltModule } from "./test-support/import-built-module.js"
import type { RuntimeSession } from "./client/session/session.js"
import type { ComposerCheckpoint, ComposerCheckpointSource } from "./client/input/input-reload-checkpoint.js"

// Only transport and rendering are replaced. The mount, reading place, and
// session owner run unchanged, so tests exercise the host-to-owner boundary.
// The stand-in app keeps the reader's place as the transcript does, in each
// session that opens, following the tail with no rows opened.
const entrypoint = fileURLToPath(new URL("index.ts", import.meta.url))
const build = await Bun.build({
  entrypoints: [entrypoint],
  target: "bun",
  conditions: ["browser"],
  plugins: [{
    name: "headless-client-host",
    setup(builder) {
      builder.onResolve({ filter: /^test-host$/ }, () => ({ path: "test-host", namespace: "fixture" }))
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: `
          export let connection;
          export let session;
          export let exit;
          export let leaveProject;
          export let onComposer;
          export let inputCheckpoint;
          export const history = { state: null, replaceState(state) { this.state = state } };
          let onMismatch;
          export function registerMismatch(callback) { onMismatch = callback }
          export function mismatch() { onMismatch() }
          export function setConnection(value) { connection = value }
          export function App(props) {
            session = props.session
            exit = props.exit
            leaveProject = props.leaveProject
            onComposer = props.onComposer
            inputCheckpoint = props.inputCheckpoint
            let opened
            const keep = () => {
              if (props.session.sessionId === opened) return
              opened = props.session.sessionId
              if (opened !== undefined && props.readingPlaces.open(opened) === undefined) props.readingPlaces.keep(opened, { following: true })
            }
            keep()
            props.session.onChange(keep)
          }
        `, loader: "js",
      }))
      builder.onLoad({ filter: /[\\/]index\.ts$/ }, async ({ path }) => ({
        contents: `import { history } from "test-host";\n${await Bun.file(path).text()}\nexport { history, setConnection, session, mismatch, exit, leaveProject, onComposer, inputCheckpoint } from "test-host";\nexport function mountForTest(host, root = { ownerDocument: document, isConnected: false, addEventListener() {}, removeEventListener() {}, replaceChildren() {}, append() {} }) { return mountClient(root, { inputScope: "headless", inputStorage: { load: async () => undefined, save: async () => {}, consume: async () => {} }, ...host }) }`,
        loader: "ts",
      }))
      builder.onResolve({ filter: /\/connection\.js$/ }, ({ importer }) =>
        importer === entrypoint ? { path: "connection", namespace: "transport" } : undefined)
      builder.onLoad({ filter: /.*/, namespace: "transport" }, () => ({
        contents: 'import { connection, registerMismatch } from "test-host"; export function createRuntimeConnection(options) { registerMismatch(options.onClientMismatch); return connection }', loader: "js",
      }))
      builder.onLoad({ filter: /[\\/]app\.tsx$/ }, () => ({
        contents: 'export { App } from "test-host"', loader: "js",
      }))
      builder.onLoad({ filter: /webview[\\/]src[\\/]modules\.ts$/ }, () => ({ contents: "export const WEB_MODULES = []", loader: "js" }))
      builder.onLoad({ filter: /[\\/]actions\.ts$/ }, () => ({
        contents: 'export function createClientActions() { return { dispose() {} } }', loader: "js",
      }))
      builder.onResolve({ filter: /^solid-js\/web$/ }, () => ({ path: "render", namespace: "render" }))
      builder.onLoad({ filter: /.*/, namespace: "render" }, () => ({
        contents: 'export function render(view) { view(); return () => {} }', loader: "js",
      }))
    },
  }],
})
assert.equal(build.success, true, build.logs.map(String).join("\n"))
const artifact = build.outputs[0]
assert.ok(artifact)
export const headlessClient: {
  setConnection(connection: RuntimeConnection): void
  mismatch(): void
  exit(): void
  leaveProject(commit: () => void): Promise<void>
  onComposer(handle: ComposerCheckpointSource): void
  readonly inputCheckpoint: ComposerCheckpoint | undefined
  /** The history of the page's tab, whose one entry the page reads and replaces. */
  readonly history: { state: unknown }
  /** `root` is for a mount that only writes text on it, such as a refusal. */
  mountForTest(host: ClientHost, root?: Pick<HTMLElement, "textContent">): ClientHandle
  readonly session: RuntimeSession
} = await importBuiltModule(artifact)
