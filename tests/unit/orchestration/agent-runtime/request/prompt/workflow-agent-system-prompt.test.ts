import { describe, expect, it } from "bun:test";
import { buildSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { loadEngineeringDoctrine, loadSystemPrompt } from "../../../../../../src/infra/definitions/agent-assets/system-prompt.js";
import { fileTemporaryDirectory, testDirectories } from "../../../../../helpers/directories.js";
import { promptOptions, type ToolPromptFields } from "../../../../../helpers/prompt-capabilities.js";
import type { AgentPurpose } from "../../../../../../src/orchestration/agent-runtime/types.js";

// The prompt of an agent of a workflow: its unattended finishing section and the stable
// tier that every such agent shares. The assembler suite owns the prompt kinds
// that every runner shares; this suite owns what only an agent of a workflow gets.

const WORKFLOW_AGENT: AgentPurpose = { kind: "workflow-agent", briefScope: { briefId: "implement" }, workflowAttemptId: "implement:attempt:1" };

const agentsMd = "Always use Bun, not Node.";
const promptRealm = testDirectories(fileTemporaryDirectory("workflow-agent-prompt-realm-"));
const corePrompt = loadSystemPrompt(promptRealm);
const engineeringDoctrine = loadEngineeringDoctrine(promptRealm);

function spec(name: string, opts: Partial<ToolPromptFields> = {}): ToolPromptFields {
  return { action: "ui_meta", description: `${name} tool`, ...opts, name };
}

const TOOLS: ToolPromptFields[] = [
  spec("bash", { description: "Run shell commands. Supports bash.", promptGuidelines: ["Always quote paths"], promptExamples: "bash ls -la" }),
  spec("read", { description: "Read files from disk. Requires path.", promptGuidelines: ["Use absolute paths"] }),
];

describe("buildSystemPrompt -- agent of a workflow", () => {
  // Only a root chat asks the person (PI-AGENT-024, PI-AGENT-082): an agent reaches its
  // parent through its session identity section, and its finishing section names no
  // question tool and no blocked handoff.
  it("opens the agent's finishing section with its unattended run", () => {
    const { stable: result } = buildSystemPrompt(promptOptions({
      corePrompt, tools: [...TOOLS, spec("message_session"), spec("subagent")], promptKind: "workflow-agent", purpose: WORKFLOW_AGENT, unattended: true, agentsMd,
    }));
    expect(result).not.toContain("**Every change is a first draft.**");
    expect(result).not.toContain("No parent can answer");
    expect(result).toContain("# Finishing the work\n- No person reads your messages while you work, and ending a turn with only a message never pauses your work.\n");
    expect(result).not.toContain("WORKING UNATTENDED:");
    expect(result).not.toContain("ask_user");
    expect(result).not.toMatch(/blocked (handoff|outcome)/);
  });

  it("keeps the shared sections in order and directs an agent without messaging to decide alone", () => {
    const { stable } = buildSystemPrompt(promptOptions({
      corePrompt, engineeringDoctrine, tools: TOOLS, promptKind: "workflow-agent", purpose: WORKFLOW_AGENT, unattended: true, agentsMd,
      scratchDir: "/scratch", checkpointAvailable: true, selfDebug: true, envBlock: "<env>cwd</env>",
    }));
    expect(stable).toContain("No parent can answer during this run. When a choice needs the design, decide on your own judgment and state each assumption in your handoff.");
    expect(stable).not.toContain("message_session");
    const sections = ["CONSTRAINTS:", "WRITING:", "COMMITS:", "ELEGANCE:", "Guidelines:", "# Examples", `# AGENTS.md Instructions\n\n${agentsMd}`];
    for (const section of sections) expect(stable.split(section)).toHaveLength(2);
    const indices = sections.map((section) => stable.indexOf(section));
    expect(indices).toEqual(indices.toSorted((a, b) => a - b));
    expect(stable).toContain("COMMITS:\n- Leave your changes uncommitted and list the files that you changed");
    expect(stable).toContain("- Always quote paths");
    expect(stable).not.toContain("# Working in Flywheel");
    expect(stable).not.toContain("PROPORTIONALITY:");
    expect(stable).not.toContain("{{");
  });
});
