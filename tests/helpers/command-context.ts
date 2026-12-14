import { mock } from "bun:test";
import type { BuiltInCommandContext } from "../../src/tui/commands/command-types.js";
import { runtimeDispatch } from "./runtime-dispatch.js";

/** A complete shell context for built-in command tests. Every action is a
 *  recording mock, the foreground is chat "chat-1" at catalog revision 4, and
 *  the runtime rejects every mutation. A test overrides the members its
 *  command reads, scripts the runtime answers its command needs, and keeps
 *  its own reference to each mock it asserts on. */
export function testCommandContext(overrides: Partial<BuiltInCommandContext> = {}): BuiltInCommandContext {
  return {
    appService: { dispatch: runtimeDispatch({}) },
    showToast: mock(() => {}),
    signals: { sessionInputMode: () => ({ kind: "chat" }), foregroundId: () => "chat-1", commandCatalogRevision: () => 4 },
    openSurface: mock(() => true),
    captureSurfaceOpener: () => () => {},
    focusSession: mock(() => {}),
    refreshCommandCatalog: mock(async () => {}),
    agentInView: () => undefined,
    ...overrides,
  };
}
