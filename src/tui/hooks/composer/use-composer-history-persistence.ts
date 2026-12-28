import { onCleanup } from "solid-js";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import { Log } from "../../../infra/diagnostics/log.js";
import { appendFileEnsuringDir, writeFileAtomic } from "../../../infra/platform/files/atomic-write.js";
import { registerPreExitCleanup } from "../../terminal/exit.js";
import { createPromptHistory } from "../../components/composer/create-composer-history.js";
import { loadPromptHistorySync } from "./composer-history-loader.js";

const log = Log.create({ service: "composer-history" });

function toJsonLines(entries: readonly string[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

/** `historyPath` is asked at each use, because an open can move the project's data while the terminal shows it. */
export function usePromptHistoryPersistence(historyPath: () => string): ReturnType<typeof createPromptHistory> {
  const promptHistory = createPromptHistory(loadPromptHistorySync(historyPath()), {
    append: async (lines) => appendFileEnsuringDir(historyPath(), toJsonLines(lines)),
    rewrite: async (entries) => writeFileAtomic(historyPath(), toJsonLines(entries)),
  });
  const release = registerPreExitCleanup(() => promptHistory.flush());
  // A project can leave the terminal before the terminal exits.
  onCleanup(() => {
    release();
    void promptHistory.flush()
      .catch((error: unknown) => { log.warn("the prompt history was not saved", { error: errorMessage(error) }); })
      .finally(() => { promptHistory.dispose(); });
  });
  return promptHistory;
}
