import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { scan } from "../../../scripts/check-terminology.js"
import { temporaryDirectories } from "../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

test("refuses the retired word for a session in text that a person reads, and allows the kind and search words", () => {
  const root = temporaryDirectory("terminology-")
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  for (const file of ["docs/elegance.md", "docs/architecture.md", "docs/terminology.md", "docs/architecture-intent/a.md", "docs/product-intent/a.md", "AGENTS.md", "README.md", "vscode/src/a.ts", "webview/src/a.ts"]) write(file, "")
  write("src/protocol/commands/names.ts", [
    `const names = { new: "New chat", list: "Chats & storage" }`,
    "const toast = `Updated the model for this chat`",
    `const row = { scope: "chat", keywords: "history chats", kind: row.kind === "chat" }`,
    `// "Close chat" is what this command was called.`,
    `const provider = "ChatGPT"`,
  ].join("\n"))
  write("webview/src/app/toolbar.tsx", `const title = "New chat"`)
  write("webview/src/app/toolbar.test.ts", `const title = "New chat"`)
  write("src/orchestration/chat/prompt.ts", `const prompt = "You work in a chat with a person."`)

  expect(scan(root, false).map(({ file, line }) => `${file}:${line}`)).toEqual(["src/protocol/commands/names.ts:1", "src/protocol/commands/names.ts:2", "webview/src/app/toolbar.tsx:1"])
})
