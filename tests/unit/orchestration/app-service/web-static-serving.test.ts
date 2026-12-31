import { describe, expect, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { serveControlUiStatic } from "../../../../src/orchestration/app-service/account/web-serving/control-ui-static"
import { temporaryDirectories } from "../../../helpers/directories"

const identity = "e".repeat(64)
const other = "f".repeat(64)

const temporaryDirectory = temporaryDirectories()

/** A built client as the runtime finds it: the page and bundles under
 *  `local/`, the root files beside them. The root sits one level inside its
 *  temporary directory, so a file that a case writes beside the root is
 *  removed with that directory. */
async function makeRoot() {
  const root = join(temporaryDirectory("flywheel-web-static-"), "client")
  await mkdir(join(root, "local"), { recursive: true })
  await writeFile(join(root, "local", "index.html"), '<html><body><div id="root" data-lane="{{lane}}">Flywheel</div></body></html>')
  await writeFile(join(root, "local", "webview.js"), "console.log('asset')")
  await writeFile(join(root, "favicon.svg"), "<svg></svg>")
  return root
}

function resolved(root: string) {
  return { kind: "resolved", root, identity } as const
}

function request(pathname: string, init?: RequestInit) {
  return new Request(`http://127.0.0.1${pathname}`, init)
}

describe("Bun Response static serving", () => {
  test("serves immutable bundles only at existing paths scoped to this runtime's identity", async () => {
    const root = await makeRoot()
    const response = await serveControlUiStatic(request(`/client/${identity}/local/webview.js`), resolved(root))

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/javascript; charset=utf-8")
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(response.headers.get("last-modified")).not.toBeNull()
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await response.text()).toBe("console.log('asset')")

    const stale = await serveControlUiStatic(request(`/client/${other}/local/webview.js`), resolved(root))
    const malformed = await serveControlUiStatic(request("/client/not-an-identity/local/webview.js", { headers: { Accept: "application/json" } }), resolved(root))
    const bare = await serveControlUiStatic(request("/local/webview.js"), resolved(root))
    const missing = await serveControlUiStatic(request(`/client/${identity}/local/missing.js`, { headers: { Accept: "text/html" } }), resolved(root))

    expect(stale.status).toBe(404)
    expect(malformed.status).toBe(404)
    expect(bare.status).toBe(404)
    expect(missing.status).toBe(404)
  })

  test("serves an uncached page with a same-origin security policy", async () => {
    const root = await makeRoot()
    const page = await serveControlUiStatic(request("/"), resolved(root), "dev")

    expect(page.status).toBe(200)
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(page.headers.get("cache-control")).toBe("no-cache")
    const csp = page.headers.get("content-security-policy")
    expect(csp?.split(/;\s*/)).toEqual(expect.arrayContaining(["script-src 'self'", "frame-ancestors 'none'", "connect-src 'self'"]))
    expect(csp).not.toContain("ws:")
    expect(csp).not.toContain("https://")
    expect(csp).not.toContain("unsafe-eval")
    expect(await page.text()).toContain('data-lane="dev">Flywheel')
  })

  test("serves the frame of an agent's page with an opaque origin and a policy that admits no request", async () => {
    const frame = await serveControlUiStatic(request("/page-frame"), resolved(await makeRoot()))
    expect(frame.status).toBe(200)
    expect(frame.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(frame.headers.get("x-frame-options")).toBe("SAMEORIGIN")
    const policy = frame.headers.get("content-security-policy")?.split(/;\s*/)
    expect(policy).toEqual(expect.arrayContaining(["sandbox allow-scripts", "default-src 'none'", "frame-ancestors 'self'"]))
    expect(policy?.some((directive) => directive.startsWith("connect-src") || directive.startsWith("frame-src"))).toBe(false)
    // The client's own page admits the served frame, whose policy then limits the page inside it.
    const page = await serveControlUiStatic(request("/"), resolved(await makeRoot()))
    expect(page.headers.get("content-security-policy")?.split(/;\s*/)).toContain("frame-src 'self'")
    expect(page.headers.get("x-frame-options")).toBe("DENY")
  })

  test("the served frame stays and shows the page of its client in a sandboxed frame inside it", async () => {
    const shell = await (await serveControlUiStatic(request("/page-frame"), resolved(await makeRoot()))).text()
    const script = /<script>([\s\S]*)<\/script>/.exec(shell)?.[1] ?? ""
    const client = {}
    const shown: { attributes: Map<string, string>; srcdoc?: string }[] = []
    let hear: ((event: { source: object; data: string }) => void) | undefined
    const page = {
      createElement: () => {
        const attributes = new Map<string, string>()
        return { attributes, setAttribute: (name: string, value: string) => { attributes.set(name, value) } }
      },
      body: { append: (frame: typeof shown[number]) => { shown.push(frame) } },
    }
    runInNewContext(script, { addEventListener: (_type: string, listener: typeof hear) => { hear = listener }, parent: client, document: page })
    hear?.({ source: {}, data: "<p>another sender</p>" })
    expect(shown).toHaveLength(0)
    hear?.({ source: client, data: "<p>plan</p>" })
    expect(shown.map(({ attributes, srcdoc }) => ({ attributes: [...attributes], srcdoc }))).toEqual([{ attributes: [["sandbox", "allow-scripts"]], srcdoc: "<p>plan</p>" }])
  })

  test("supports HEAD and Last-Modified revalidation", async () => {
    const root = await makeRoot()
    const head = await serveControlUiStatic(request("/favicon.svg", { method: "HEAD" }), resolved(root))
    const lastModified = head.headers.get("last-modified")!

    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength("<svg></svg>")))
    expect(await head.text()).toBe("")

    const notModified = await serveControlUiStatic(request("/favicon.svg", { headers: { "If-Modified-Since": lastModified } }), resolved(root))
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get("cache-control")).toBe("no-cache")
    expect(notModified.headers.get("last-modified")).toBe(lastModified)
  })

  test("falls back to the SPA only for HTML reads of page addresses", async () => {
    const root = await makeRoot()
    const spa = await serveControlUiStatic(request("/sessions/1", { headers: { Accept: "text/html" } }), resolved(root))
    const bare = await serveControlUiStatic(request(`/client/${identity}`, { headers: { Accept: "text/html" } }), resolved(root))
    const post = await serveControlUiStatic(request("/sessions/1", { method: "POST", headers: { Accept: "text/html" } }), resolved(root))
    const nonHtml = await serveControlUiStatic(request("/sessions/1", { headers: { Accept: "application/json" } }), resolved(root))
    const asset = await serveControlUiStatic(request("/assets/missing.js", { headers: { Accept: "text/html" } }), resolved(root))

    expect(spa.status).toBe(200)
    expect(spa.headers.get("content-security-policy")).toContain("script-src 'self'")
    expect(spa.headers.get("cache-control")).toBe("no-cache")
    expect(await spa.text()).toContain("Flywheel")
    expect(bare.status).toBe(200)
    expect(await bare.text()).toContain("Flywheel")
    expect(post.status).toBe(404)
    expect(nonHtml.status).toBe(404)
    expect(asset.status).toBe(404)
  })

  test("rejects encoded traversal and files outside the repository root", async () => {
    const root = await makeRoot()
    const outside = join(root, "..", "outside-static-secret.txt")
    await writeFile(outside, "secret")
    await symlink(outside, join(root, "escape.txt"))

    for (const path of ["/%2e%2e/outside-static-secret.txt", "/..%2foutside-static-secret.txt", "/escape.txt", "/%00.txt"]) {
      const response = await serveControlUiStatic(request(path), resolved(root))
      expect(response.status, path).toBe(404)
      expect(await response.text()).not.toContain("secret")
    }
  })

  test("preparing is retryable and failed is terminal", async () => {
    const preparing = await serveControlUiStatic(request("/icon.svg", { headers: { Accept: "image/*" } }), { kind: "preparing" })
    expect(preparing.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    const failed = await serveControlUiStatic(request("/"), { kind: "failed", error: "the web client build exited 1" })

    expect(preparing.status).toBe(503)
    expect(preparing.headers.get("cache-control")).toBe("no-store")
    expect(preparing.headers.get("retry-after")).toBe("1")
    expect(failed.status).toBe(500)
    expect(failed.headers.get("retry-after")).toBeNull()
    expect(failed.headers.get("content-security-policy")).not.toBeNull()
    expect(await failed.text()).toContain("the web client build exited 1")
  })

  test("a page load while the client is prepared gets a themed page that retries by itself", async () => {
    const navigation = { headers: { Accept: "text/html,application/xhtml+xml" } }
    const visit = request("/session/s-1?view=chat", navigation)
    const retry = request("/starting/dev", { method: "POST" })
    const ready = resolved(await makeRoot())
    expect((await serveControlUiStatic(retry, ready, "installed")).status).toBe(409)
    expect((await serveControlUiStatic(retry, { kind: "preparing" }, "dev")).status).toBe(204)
    const opened = await serveControlUiStatic(retry, ready, "dev")
    expect(opened.status).toBe(200)
    expect(await opened.text()).toContain('data-lane="dev">Flywheel')
    const preparing = await serveControlUiStatic(visit, { kind: "preparing" }, "dev")
    expect(preparing.status).toBe(503)
    expect(preparing.headers.get("retry-after")).toBe("1")
    expect(preparing.headers.get("content-type")).toBe("text/html; charset=utf-8")
    const page = await preparing.text()
    expect(page).not.toContain('http-equiv="refresh"')
    expect(page).toContain('data-start="/starting/dev"')
    expect(page).toContain("background:var(--fw-bg)")
    expect(page).toContain("Preparing the web client.")

    const failed = await serveControlUiStatic(request("/", navigation), { kind: "failed", error: "the web client is not at /x/webview" })
    expect(failed.status).toBe(500)
    const failure = await failed.text()
    expect(failure).toContain("background:var(--fw-bg)")
    expect(failure).toContain('<p role="alert">the web client is not at /x/webview</p>')
    expect(failure).not.toContain('http-equiv="refresh"')
  })
})
