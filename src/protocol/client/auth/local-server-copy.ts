/** The words of the Add local server action, shared by every client that offers it. */
export const LOCAL_SERVER_COPY = {
  action: "Add local server",
  lead: "Address of an OpenAI-compatible server on this machine or your network, such as Ollama, LM Studio, llama.cpp, or vLLM. It needs no API key.",
  placeholder: "http://localhost:11434",
  searching: "Looking for a server on the usual ports...",
  found: "Found a server on a usual port.",
  checking: "Checking the server...",
  removeTitle: (label: string) => `Remove ${label}?`,
  removeDetail: (id: string) => `Flywheel removes [local_providers.${id}] from flywheel.toml. The server itself is not changed.`,
  removeConfirm: "Remove",
  /** The result line after an add: the entry's id and how many models the server listed. */
  added: (id: string, modelCount: number) => `Added ${id}: ${modelCount} ${modelCount === 1 ? "model" : "models"}`,
} as const
