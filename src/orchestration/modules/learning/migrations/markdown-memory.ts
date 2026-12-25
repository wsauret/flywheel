import { basename, dirname } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { LEARNING_REACHES, type LearningScope } from "../../../../infra/definitions/learning/learning-scope.js"
import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import { directoryComponents } from "../../../../infra/platform/files/write-file-under.js"
import { releaseLockSyncIn } from "../../../../infra/process/locks/lock-steps.js"
import { acquireLockSyncIn } from "../../../../infra/process/locks/ownership-file-lock.js"
import { createMemoryStoreConfig, MAX_MEMORY_FILE_BYTES, normalizeEntries, parseMemoryDocument, serializeEntries, type MemoryEntry, type MemoryStoreConfig } from "../memory-store.js"

const log = Log.create({ service: "memory-store" })

/** Converts both memory stores of one project. A file that cannot be converted keeps its bytes and gives one warning; it
 *  never stops the start.
 *  Compatibility: last written by v0.1.7. */
export function convertMarkdownMemory({ projectRoot, accountHome }: Pick<ProjectDirectories, "projectRoot" | "accountHome">): void {
  const config = createMemoryStoreConfig(projectRoot, accountHome)
  for (const reach of LEARNING_REACHES) {
    try {
      convertMarkdownStore(config, reach)
    } catch (error) {
      log.warn("Flywheel could not convert a Markdown memory file of an earlier release. The file is unchanged, and its entries are not in memory until it can.", {
        code: "memory-markdown-unconverted", reach, error: errorMessage(error),
      })
    }
  }
}

/** Rewrites one memory store that v0.0.8 or an earlier release kept as a Markdown file to its JSON document, under the
 *  store's lock, and then removes the Markdown file. A store that already has its document keeps it, and the Markdown
 *  file beside it stays unread, because every later change went to the document. Throws an error that names the Markdown
 *  file when it cannot be converted. A writer must then refuse, because a new document would hide the file for good. */
export function convertMarkdownStore(config: MemoryStoreConfig, reach: LearningScope): void {
  const location = config.locations[reach]
  const directory = openExistingContainedDirectory(location.baseDir, directoryComponents(dirname(location.relativePath)))
  if (directory === undefined) return
  const storeName = basename(location.relativePath)
  const markdownName = `${basename(storeName, ".json")}.md`
  try {
    if (!directory.hasEntry(markdownName) || directory.hasEntry(storeName)) return
    const hold = acquireLockSyncIn(directory, `${storeName}.lock`)
    try {
      // Another process can have converted the store before this one took the lock.
      const bytes = directory.hasEntry(storeName) ? undefined : directory.readFile(markdownName, MAX_MEMORY_FILE_BYTES)
      if (bytes === undefined) return
      const entries = normalizeEntries(parseMarkdown(new TextDecoder("utf-8", { fatal: true }).decode(bytes)))
      const unpublished = directory.writeFile(storeName, serializeEntries(entries))
      if (unpublished) throw unpublished
      directory.removeFile(markdownName)
      log.info("Converted a Markdown memory file to its JSON document.", { reach, entryCount: entries.length })
    } finally {
      releaseLockSyncIn(directory, hold)
    }
  } catch (error) {
    throw new Error(`${markdownName} could not be converted: ${errorMessage(error)}`, { cause: error })
  } finally {
    directory.close()
  }
}

const HEADER_PATTERN = /^§( protected)?$/gm
const HEADER_PREFIX = /^§(?: protected)?(?:\n|$)/
const ENTRY_DELIMITER = "\n§\n"

/** Three shapes exist on disk: the JSON document under the old name, the `§` header grammar where a standalone `§` or
 *  `§ protected` line starts each entry, and the oldest delimiter grammar where `§` lines only separate entries. The
 *  header grammar reads every header as metadata for the entry below it. */
function parseMarkdown(raw: string): readonly MemoryEntry[] {
  const normalized = raw.replaceAll("\r\n", "\n")
  if (normalized.trimStart().startsWith("{")) return parseMemoryDocument(normalized)
  if (!HEADER_PREFIX.test(normalized)) {
    return normalized.split(ENTRY_DELIMITER).map((content) => ({ content: content.trim(), protected: false }))
  }
  const headers = [...normalized.matchAll(HEADER_PATTERN)]
  return headers.map((header, index) => {
    const bodyStart = header.index + header[0].length + 1
    const bodyEnd = headers[index + 1]?.index ?? normalized.length
    return { content: normalized.slice(bodyStart, bodyEnd).trim(), protected: header[1] !== undefined }
  })
}
