import { describe, expect, test } from "bun:test"
import { composeHeader } from "../../../../src/protocol/client/session/header/header-composition.js"
import { moduleDomainReader } from "../../../../src/protocol/client/modules/module-domain.js"
import type { GithubReading, GithubStatusView } from "../../../../src/protocol/modules/github-status.js"
import type { HeaderViews } from "../../../../src/protocol/protocol-module.js"

type Commit = Extract<GithubReading, { readonly kind: "commit" }>

/** Both readings of the chat in /repo on branch feature, as a client's header composes them. */
function rows(status: GithubStatusView | undefined, views: Partial<HeaderViews> = {}, editing = false) {
  const { chosen: [pullRequest, ci] } = composeHeader({
    choice: ["pull-request", "ci"], enabled: ["github-status"], editing,
    views: { surface: "terminal", project: "repo", statistics: undefined, directory: "/repo", branch: "feature", read: moduleDomainReader((domain) => domain.domain === "github_status" ? status : undefined), ...views },
  })
  if (pullRequest === undefined || ci === undefined) throw new Error("The module contributes both readings")
  return { pullRequest, ci }
}
const holding = (reading: GithubReading): GithubStatusView => ({ directories: { "/repo": { branch: "feature", reading } } })
const commit = (fields: Partial<Commit>) => holding({ kind: "commit", pullRequest: null, checks: null, ...fields })

const url = "https://github.com/acme/app/pull/5401"
const open = { number: 5401, state: "open", review: null, url } as const

describe("the GitHub header readings", () => {
  test.each([
    [open, [{ text: "#5401" }], "#5401 open"],
    [{ ...open, review: "approved" }, [{ text: "#5401" }, { text: "✓", tone: "success" }], "#5401 approved"],
    [{ ...open, review: "changes-requested" }, [{ text: "#5401" }, { text: "✗", tone: "error" }], "#5401 changes requested"],
    [{ ...open, state: "draft" }, [{ text: "#5401" }, { text: "draft" }], "#5401 draft"],
    [{ ...open, state: "merged", review: "approved" }, [{ text: "#5401" }, { text: "✓", tone: "success" }, { text: "merged" }], "#5401 merged, approved"],
  ] as const)("the pull request %j reads as its number, mark, and state, and opens its page", (pullRequest, parts, words) => {
    expect(rows(commit({ pullRequest })).pullRequest).toEqual({ id: "pull-request", label: "Pull request", parts, words, action: { kind: "link", url } })
  })

  test("CI reads as one mark per state, needs no pull request, and gives the web editor the count", () => {
    const ci = (state: "passed" | "failed" | "running", count: number, total: number, surface: HeaderViews["surface"] = "terminal") => rows(commit({ checks: { state, count, total, url } }), { surface }).ci
    expect(ci("passed", 4, 4)).toEqual({ id: "ci", label: "CI", parts: [{ text: "ci" }, { text: "✓", tone: "success" }], words: "passed", action: { kind: "link", url } })
    expect(ci("failed", 1, 4).parts).toEqual([{ text: "ci" }, { text: "✗", tone: "error" }])
    expect(ci("running", 2, 4).parts).toEqual([{ text: "ci" }, { text: "●" }])
    expect(ci("passed", 4, 4, "webview").words).toBe("4 of 4 checks passed")
    expect(ci("failed", 1, 1, "webview").words).toBe("1 of 1 check failed")
  })

  test("an empty reading takes no room and says why", () => {
    expect(rows(commit({})).pullRequest).toEqual({ id: "pull-request", label: "Pull request", parts: [], words: "no pull request" })
    expect(rows(commit({})).ci).toEqual({ id: "ci", label: "CI", parts: [], words: "no checks" })
    const words = (["not-pushed", "no-github-remote", "gh-missing", "signed-out", "failed"] as const).map((reason) => rows(holding({ kind: "empty", reason })).ci.words)
    expect(words).toEqual(["not pushed", "no GitHub remote", "gh is not installed", "signed out of gh", "GitHub did not answer"])
    expect(rows(undefined).ci).toMatchObject({ parts: [], words: "checked only while shown" })
    expect(rows(commit({}), { branch: undefined }).ci).toMatchObject({ parts: [], words: "not on a branch" })
  })

  test("while the person edits the header, every empty reading shows its placeholder", () => {
    const empty = [
      rows(commit({}), {}, true), rows(undefined, {}, true), rows(commit({}), { branch: undefined }, true), rows(commit({}), { branch: "next" }, true),
      ...(["not-pushed", "no-github-remote", "gh-missing", "signed-out", "failed"] as const).map((reason) => rows(holding({ kind: "empty", reason }), {}, true)),
    ]
    for (const { pullRequest, ci } of empty) {
      expect(pullRequest.parts).toEqual([{ text: "#…", tone: "muted" }])
      expect(ci.parts).toEqual([{ text: "ci …", tone: "muted" }])
    }
  })

  test("a reading of another branch or directory never shows", () => {
    const status = commit({ pullRequest: open })
    expect(rows(status, { branch: "next" }).pullRequest).toMatchObject({ parts: [], words: "asking GitHub" })
    expect(rows(status, { directory: "/other" }).pullRequest).toMatchObject({ parts: [], words: "asking GitHub" })
  })
})
