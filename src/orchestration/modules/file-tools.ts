import type { RuntimeTool } from "../agent-runtime/tools/types.js"
import type { ToolDeclaration } from "../module-contract/module-seams.js"
import { applyPatchDefinition } from "../agent-runtime/tools/edit/apply-patch.js"
import { editDefinition } from "../agent-runtime/tools/edit/edit.js"
import { readDefinition, wholeFileReadDefinition } from "../agent-runtime/tools/read/read.js"
import { readFileDefinition } from "../agent-runtime/tools/read/read-file.js"
import { shelllessWriteDefinition, writeDefinition } from "../agent-runtime/tools/edit/write.js"
import { writeFileDefinition } from "../agent-runtime/tools/edit/write-file.js"
import type { FirstPartyModule } from "../module-contract/module-catalog.js"

function policy(tool: RuntimeTool, order: number): Omit<ToolDeclaration, "registrations"> {
  return {
    category: "core",
    action: tool.action,
    cloneInheritance: "inherit",
    learningReviewExecutable: false,
    semanticBundle: "file-media",
    personaBaseline: true,
    personaOrder: order,
    registryOrder: order,
  }
}

/** One file edit tool. The serving model's interaction profile selects the
 *  string edit or the `apply_patch` registration. */
const edit = {
  ...policy(editDefinition, 1),
  registrations: {
    [editDefinition.name]: { capabilities: [], interactionContract: "file-edit:edit", create: () => ({ tool: editDefinition }) },
    [applyPatchDefinition.name]: {
      capabilities: [],
      interactionContract: "file-edit:apply_patch",
      scriptSibling: editDefinition.name,
      // Its one guideline keeps the agent from the shell's patch command.
      create: ({ kernel }) => ({ tool: kernel.treeCapabilities("bash") ? applyPatchDefinition : { ...applyPatchDefinition, promptGuidelines: undefined } }),
    },
  },
} satisfies ToolDeclaration

/** An agent of a workflow reads whole files, so the evidence for its handoff is the code itself. Every other agent
 *  reads a large code file as its structural summary. The request's purpose
 *  is the one place that knows the agent kind, so the read tool takes no
 *  input for it, and both behaviors advertise one description: every agent
 *  of a chat tree shares one engine host, which fixes the tool bytes at
 *  launch (ARCH-CONTEXT-018). */
const read = {
  ...policy(readDefinition, 3),
  registrations: {
    [readDefinition.name]: {
      capabilities: [],
      safeToRepeat: true,
      create: ({ kernel }) => ({ tool: kernel.purpose.kind === "workflow-agent" ? wholeFileReadDefinition : readDefinition }),
    },
    read_file: { capabilities: [], scriptFunction: "Bun.file", recordsWhenTaken: true, safeToRepeat: true, create: () => ({ tool: readFileDefinition }) },
  },
} satisfies ToolDeclaration

const write = {
  ...policy(writeDefinition, 6),
  registrations: {
    [writeDefinition.name]: { capabilities: [], create: ({ kernel }) => ({ tool: kernel.treeCapabilities("bash") ? writeDefinition : shelllessWriteDefinition }) },
    write_file: { capabilities: [], scriptFunction: "Bun.write", create: () => ({ tool: writeFileDefinition }) },
  },
} satisfies ToolDeclaration

export const fileToolsModule = {
  id: "file-tools",
  dependencies: [],
  contributions: [
    { domain: "tools" as const, id: editDefinition.name, value: { kind: "tool" as const, name: editDefinition.name, declaration: edit } },
    { domain: "tools" as const, id: readDefinition.name, value: { kind: "tool" as const, name: readDefinition.name, declaration: read } },
    { domain: "tools" as const, id: writeDefinition.name, value: { kind: "tool" as const, name: writeDefinition.name, declaration: write } },
    { domain: "settings", id: "file-tools", value: { control: "binary", topic: "Tools & permissions", heading: "Files", shortcutRank: 190, label: "File tools", description: "Let agents read and edit files." } },
  ],
} as const satisfies FirstPartyModule
