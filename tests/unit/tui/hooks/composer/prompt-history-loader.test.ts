import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { loadPromptHistorySync } from "../../../../../src/tui/hooks/composer/composer-history-loader.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

describe("loadPromptHistorySync", () => {
  const temporaryDirectory = temporaryDirectories()
  test("starts empty and keeps prompts in order across corrupt, non-string and blank lines", async () => {
    const filePath = join(temporaryDirectory("composer-history-loader-test-"), "history.jsonl")
    expect(loadPromptHistorySync(filePath)).toEqual([])
    await Bun.write(filePath, '"first"\nnot valid json\n42\n["not a prompt"]\n"last"\n\n')

    expect(loadPromptHistorySync(filePath)).toEqual(["first", "last"])
  })
})
