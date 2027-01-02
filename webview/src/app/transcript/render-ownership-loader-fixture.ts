import { fileURLToPath } from "node:url"
import { loadTranscriptFixture } from "./transcript-fixture-build.js"

export const { mountToolGroup, mountTimedRows, mountUserMessage, mountTool, mountActivityStatus, mountAgentGroup, mountMarkdown, mountFileDiff }: typeof import("./render-ownership-fixture.js") =
  await loadTranscriptFixture(fileURLToPath(new URL("render-ownership-fixture.ts", import.meta.url)))
