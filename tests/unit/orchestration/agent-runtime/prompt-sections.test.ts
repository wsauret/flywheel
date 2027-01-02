import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMPLIED_CAPABILITIES } from "../../../../scripts/capability-terms.js";
import { planPromptRequest, promptParts, type PlannedRequest, type PromptAssembly, type PromptSources } from "../../../../scripts/prompt-assembly.js";
import { SHIPPED_MODULES } from "../../../../scripts/shipped-modules.js";
import { loadEngineeringDoctrine, loadSystemPrompt } from "../../../../src/infra/definitions/agent-assets/system-prompt.js";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";
import type { SystemPromptPart } from "../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { installedPersonaToolEntries } from "../../../../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js";
import type { AgentPurpose } from "../../../../src/orchestration/agent-runtime/types.js";
import { loadConfig } from "../../../../src/orchestration/config/loader.js";
import { workflowsModeOf } from "../../../../src/orchestration/config/module-descriptor.js";
import { captureRuntimeConfigRequest } from "../../../../src/orchestration/config/request-config.js";
import { DEVELOPMENT_MODULES } from "../../../../src/orchestration/development-modules.js";
import { composedPromptSections, effectiveModuleIds, installedDefinitionBundles, type FirstPartyModuleComposition } from "../../../../src/orchestration/module-contract/module-catalog.js";
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition.js";
import { SUBAGENT_HANDOFF_SCHEMA } from "../../../../src/orchestration/modules/subagents/execution/prompts.js";
import type { SessionIdentity } from "../../../../src/orchestration/session/control/messaging/session-messaging.js";
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js";
import { isPromptSectionSwitch, KERNEL_PROMPT_SECTIONS, PROMPT_SECTION_SWITCHES, promptSectionsOff, type PromptSectionSwitch } from "../../../../src/protocol/settings/prompt-sections.js";
import { createProjectDefinitionRegistry } from "../../../../src/workflows/definitions/definition-registry.js";
import { unusedSessionMessaging } from "../../../helpers/child-session-control.js";
import { projectFolders } from "../../../helpers/directories.js";
import { isOneOf } from "../../../../src/infra/guards/is-one-of.js";

// The sections of the built-in instructions (ARCH-CONTEXT-051), read from the prompts that the production assembly
// builds for each reader: no text without a listed section, and each switch removes its own text alone (PI-CAP-037).

const CATALOG = [...SHIPPED_MODULES, ...DEVELOPMENT_MODULES];
const ALL_IDS: readonly ModuleId[] = CATALOG.map((module) => module.id);
const root = mkdtempSync(join(tmpdir(), "flywheel-prompt-sections-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const definitions = createProjectDefinitionRegistry({ ...projectFolders(root), userDataRoot: root, accountHome: root, skillRoots: [], bundles: installedDefinitionBundles(), personaToolEntries: installedPersonaToolEntries() }).captureRevision();
const loaded = loadConfig(undefined, {}, root);
const configWithout = (disabled: readonly string[]) => captureRuntimeConfigRequest({ revision: 0, config: { ...loaded.config, disabled_prompt_sections: disabled }, warnings: [], diagnostics: [], sourceIdentity: "prompt-sections", status: { kind: "missing" } }, "default");

const PERSON_MEMORY = "# Memory\n\nThe person prefers tabs.";
const SOURCES: PromptSources = {
  corePrompt: loadSystemPrompt({ stateDir: projectStateDir(root), userDataRoot: root }),
  engineeringDoctrine: loadEngineeringDoctrine({ stateDir: projectStateDir(root), userDataRoot: root }),
  agentsMd: "Commit nothing.", memory: () => PERSON_MEMORY,
};

const CHAT: SessionIdentity = { sessionId: "chat", conversationId: "chat", kind: "chat", rootSessionId: "chat" };
const CHILD: SessionIdentity = { sessionId: "child", conversationId: "child", kind: "subagent", parent: { sessionId: "chat", name: "Sections" }, rootSessionId: "chat" };
interface Reader {
  readonly name: string;
  readonly purpose: AgentPurpose;
  readonly identity: SessionIdentity;
  readonly model: PromptAssembly["servingModel"];
}
const SOL = { model: "gpt-6.2-sol", modelFamily: "openai" } as const;
const CHAT_READER: Reader = { name: "chat", purpose: { kind: "interactive-chat" }, identity: CHAT, model: SOL };
const SUBAGENT_READER: Reader = { name: "subagent", purpose: { kind: "subagent", renderAs: "subagent", parentToolUseId: "call" }, identity: CHILD, model: SOL };
const WORKFLOW_READER: Reader = {
  name: "workflow agent", purpose: { kind: "workflow-agent", briefScope: { briefId: "brief" }, workflowAttemptId: "attempt" }, model: SOL,
  identity: { ...CHILD, kind: "workflow-agent", workflowMembership: { kind: "attempt", workflowId: "workflow", attemptId: "attempt" } },
};
const READERS: readonly Reader[] = [
  CHAT_READER,
  ...["claude-fable-5.1", "claude-fable-5.2", "gemini-4-carbon"].map((model): Reader => ({ ...CHAT_READER, name: `chat on ${model}`, model: { model, modelFamily: "anthropic" } })),
  { ...CHAT_READER, name: "unattended chat", purpose: { kind: "unattended-chat" } },
  SUBAGENT_READER, WORKFLOW_READER,
];
/** The readers of an interactive chat's tree, for which a person turns a section off. */
const TREE_READERS = [CHAT_READER, SUBAGENT_READER, WORKFLOW_READER];

function selection(off: readonly string[]): FirstPartyModuleComposition {
  const effective = new Set<string>(effectiveModuleIds(ALL_IDS.filter((id) => !off.includes(id)), CATALOG));
  return composeFirstPartyModules(CATALOG, ALL_IDS.filter((id) => !effective.has(id)));
}
const ALL_ON = selection([]);

interface Prompt {
  readonly parts: readonly SystemPromptPart[];
  readonly tools: PlannedRequest["tools"];
}

/** What `reader` gets with the modules of `composition` on and the sections of `disabled` off. */
async function promptOf(reader: Reader, composition = ALL_ON, disabled: readonly string[] = [], sources = SOURCES): Promise<Prompt> {
  const { purpose, identity, model } = reader;
  const chat = purpose.kind === "interactive-chat";
  const assembly: PromptAssembly = {
    projectRoot: root, userDataRoot: root, accountHome: root, scratchDir: join(root, "session", "scratch"), definitions, runtimeConfig: configWithout(disabled),
    capture: composition, live: composition, workflowsMode: workflowsModeOf(ALL_IDS.filter((id) => composition.enabledModuleIds.includes(id)), false), servingModel: model, hosts: true,
  };
  const planned = await planPromptRequest(assembly, { personas: definitions.personas, purpose, askUser: chat, sessions: unusedSessionMessaging(), ...(chat ? {} : { handoffSchema: { schema: SUBAGENT_HANDOFF_SCHEMA } }) });
  return { parts: await promptParts(assembly, purpose, planned, { ...sources, sessionIdentity: identity }), tools: planned.tools };
}

/** Everything that a request sends about each tool. */
const toolTexts = (tools: Prompt["tools"]): readonly (readonly [name: string, text: string])[] => [...tools].map(([name, tool]) =>
  [name, [tool.description, JSON.stringify(tool.inputSchema), ...tool.promptGuidelines ?? [], ...tool.livePromptGuidelines?.() ?? [], tool.promptExamples ?? ""].join("\n")]);

/** The text of each section of a prompt, without the blank lines and the rules between chapters. */
function textBySection(parts: readonly SystemPromptPart[]): ReadonlyMap<string | undefined, string> {
  const texts = new Map<string | undefined, string>();
  for (const run of parts.flatMap((part) => part.runs)) texts.set(run.section, `${texts.get(run.section) ?? ""}\n${run.text}`);
  return new Map([...texts].map(([section, text]) => [section, text.replace(/^---$/gm, "").replace(/\s+/g, " ").trim()]));
}

/** What the engineering doctrine states to `reader` in place of the Commit and push section while that switch is off:
 *  an agent that another agent started still reports to it which files it changed (PI-AGENT-190). */
const uncommitted = (reader: Reader): string => `COMMITS:\n- ${reader === CHAT_READER
  ? "Leave your edits uncommitted in the project's checkout. Commit, push, or open a pull request only when the person or the repository's instructions ask for it."
  : "Leave your changes uncommitted and list the files that you changed, unless your assignment or brief names publication."}`;

const sentencesOf = (text: string): string[] => text.split(/(?<=[.:;,])\s+/);

describe("the sections of the built-in instructions", () => {
  const prompts = new Map<Reader, Prompt>();
  beforeAll(async () => { for (const reader of READERS) prompts.set(reader, await promptOf(reader)); });
  const allOn = (reader: Reader): Prompt => {
    const prompt = prompts.get(reader);
    if (!prompt) throw new Error(`no prompt of the ${reader.name}`);
    return prompt;
  };

  /** Each piece of a prompt that belongs to no section of `composition`'s list. */
  const outsideTheList = (reader: Reader, { parts }: Prompt, composition: FirstPartyModuleComposition): string[] => {
    const listed = new Set(composedPromptSections(composition).map(({ id }) => id));
    return parts.flatMap((part) => part.runs.flatMap((run) => run.section !== undefined && listed.has(run.section) ? [] : [`${reader.name}, ${part.label}, section ${run.section}: ${run.text.trim().slice(0, 200)}`]));
  };

  test("hold every text of every prompt, and list each section once with its switch or the reason that it has none", () => {
    expect(READERS.flatMap((reader) => outsideTheList(reader, allOn(reader), ALL_ON))).toEqual([]);
    const listed = composedPromptSections(ALL_ON);
    expect(new Set(listed.map(({ id }) => id)).size).toBe(listed.length);
    for (const { id, name, description, because } of listed) {
      expect({ id, complete: name !== "" && description !== "", because: because !== undefined }).toEqual({ id, complete: true, because: !isPromptSectionSwitch(id) });
    }
  });

  test("come from the modules that are on: one that is off adds no section and no text without one", async () => {
    const kernel = KERNEL_PROMPT_SECTIONS.map(({ id }) => id);
    expect(composedPromptSections(selection(ALL_IDS)).map(({ id }) => id)).toEqual(kernel);
    const contributors = new Set(ALL_ON.contributions.flatMap((entry) => entry.domain === "promptSections" ? [entry.module] : []));
    expect(contributors.size).toBeGreaterThan(5);
    for (const id of contributors) {
      const composition = selection([id]);
      const own = new Set(ALL_ON.contributions.flatMap((entry) => entry.domain === "promptSections" && entry.module === id ? [entry.id] : []));
      expect(composedPromptSections(composition).map((section) => section.id).filter((section) => own.has(section))).toEqual([]);
      for (const reader of TREE_READERS) expect(outsideTheList(reader, await promptOf(reader, composition), composition)).toEqual([]);
    }
  });

  // The text of a tool belongs to the section "Tool rules" and leaves with the tool, so no switch can remove it. A
  // sentence there that states the rule of a switch would therefore stay when a person turns the switch off.
  const WORDS = {
    publishing: IMPLIED_CAPABILITIES.find(({ id }) => id === "publishing")?.phrases.filter((phrase) => !phrase.source.includes("worktree")) ?? [],
    worktrees: [/\bworktrees?\b/i],
    autonomy: [/\bkeep working\b/i, /\buntil the (?:task|work) is done\b/i, /\bask(?:ing)? (?:the user|for permission) before\b/i],
    method: [/\bbefore you (?:report|call) (?:work|a task) (?:as )?done\b/i, /\broot causes?\b/i, /\bone coherent change\b/i, /\bexpand its scope\b/i],
    design: [/\belegan(?:t|ce)\b/i, /\bchurn\b/i, /\babstractions?\b/i],
    writing: [/\bcode comments?\b/i, /\bem[- ]dash(?:es)?\b/i, /\bhard-wrap\b/i],
    logging: [/\blog (?:records?|volume)\b/i, /\bdebug level\b/i, /\binstrument\b/i],
    "reply-style": [/\bpronouns?\b/i, /\bsimplified technical english\b/i, /\bone idea per sentence\b/i],
    "model-tuning": [/\bprogress updates?\b/i, /\bthe final message\b/i],
  } as const satisfies { readonly [id in PromptSectionSwitch]: readonly RegExp[] };
  /** Sentences of tools that use such a word for what the tool itself does. */
  const ABOUT_THE_TOOL: readonly (readonly [tool: string, sentence: RegExp])[] = [
    ["bash", /^Keep writes inside the project, Flywheel's own folders, and registered worktrees,/],
    ["bash", /^Each line of stdout and stderr is an event - you keep working and notifications arrive in the chat\.$/],
    ["change_directory", /\ba worktree that you (?:created|work in)\b/],
    ["message_session", /^Peers are not your workers:/],
    ["subagent", /"publication"|\bdetached worktree\b|\band so is publication\b/],
    ["trigger", /^When you open a pull request, watch it\b|\bto follow a pull request\.$/],
    ["workflow", /^When several units each need the same chain,/],
  ];

  test("leave no rule of a switch in the text of a tool", () => {
    const rules = READERS.flatMap((reader) => toolTexts(allOn(reader).tools).flatMap(([name, text]) =>
      text.split(/\n|\\n|(?<=[.!?])\s+/).flatMap((sentence) => PROMPT_SECTION_SWITCHES
        .filter(({ id }) => WORDS[id].some((word) => word.test(sentence)) && !ABOUT_THE_TOOL.some(([tool, about]) => tool === name && about.test(sentence)))
        .map(({ id }) => `${name}, ${id}: ${sentence.slice(0, 300)}`))));
    expect([...new Set(rules)]).toEqual([]);
  });

  for (const { id } of PROMPT_SECTION_SWITCHES) {
    test(`leave alone with the ${id} switch, for the chat and its agents, and keep every tool`, async () => {
      for (const reader of TREE_READERS) {
        const before = allOn(reader);
        const after = await promptOf(reader, ALL_ON, [id]);
        expect(toolTexts(after.tools)).toEqual(toolTexts(before.tools));

        const [on, off] = [textBySection(before.parts), textBySection(after.parts)];
        const left = promptSectionsOff([id]);
        const changed = [...new Set([...on.keys(), ...off.keys()])].filter((section) => on.get(section) !== off.get(section));
        // Every section that the reader gets text of leaves. Commit and push states instead that edits stay uncommitted.
        expect(changed.filter((section) => isOneOf(left, section))).toEqual(left.filter((gone) => on.has(gone)).toSorted((a, b) => [...on.keys()].indexOf(a) - [...on.keys()].indexOf(b)));
        for (const gone of left) expect(off.get(gone)).toBe(gone === "publishing" ? uncommitted(reader).replace("\n", " ") : undefined);
        // Only Commit and push changes the words of another section: where such a sentence speaks of publication.
        for (const section of changed.filter((candidate) => !isOneOf(left, candidate))) {
          expect(id).toBe("publishing");
          const kept = new Set(sentencesOf(off.get(section) ?? ""));
          const replaced = sentencesOf(on.get(section) ?? "").filter((sentence) => !kept.has(sentence)).join(" ");
          expect(replaced).toMatch(/\b(?:commits?|publi(?:sh|cation)|pull request|merge)/i);
        }
      }
    });
  }

  test("keep the words of a person and a repository whole with every switch off", async () => {
    const sources: PromptSources = {
      corePrompt: "You are my agent.\n{{if:section:method}}\nProve it.\n{{end}}", engineeringDoctrine: "Commit and push at once.\n{{if:section:design}}\nBe elegant.\n{{end}}",
      agentsMd: "Commit and push each change.\n{{if:section:publishing}}\nPush.\n{{end}}", memory: () => PERSON_MEMORY,
    };
    const every = PROMPT_SECTION_SWITCHES.map(({ id }) => id);
    for (const reader of TREE_READERS) {
      const { parts } = await promptOf(reader, ALL_ON, every, sources);
      const own = parts.flatMap((part) => part.runs).filter((run) => run.section === "own-instructions").map((run) => run.text).join("\n");
      expect(own).toContain(sources.engineeringDoctrine);
      expect(own).toContain(sources.agentsMd ?? "");
      if (reader !== CHAT_READER) expect(own).toContain(sources.corePrompt);
      if (reader !== SUBAGENT_READER) expect(parts.map((part) => part.text).join("\n")).toContain("The person prefers tabs.");
    }
  });

  test("say after a person's own doctrine that edits stay uncommitted, only while Commit and push is off and a shell is there", async () => {
    const written = "Write short functions.";
    const own = { section: "own-instructions", text: written };
    // An empty file is a person's own doctrine too: it replaces the bundled one with nothing.
    for (const { engineeringDoctrine, alone, before } of [
      { engineeringDoctrine: `${written}\n`, alone: [own], before: "\n\n---\n\n" },
      { engineeringDoctrine: "", alone: [], before: "" },
    ]) {
      const doctrineOf = async (reader: Reader, disabled: readonly string[], composition = ALL_ON) =>
        (await promptOf(reader, composition, disabled, { ...SOURCES, engineeringDoctrine })).parts.filter((part) => part.label === "engineering doctrine").flatMap((part) => part.runs);
      for (const reader of TREE_READERS) {
        expect(await doctrineOf(reader, [])).toEqual(alone);
        for (const disabled of [["publishing"], PROMPT_SECTION_SWITCHES.map(({ id }) => id)]) {
          expect(await doctrineOf(reader, disabled)).toEqual([...alone, { section: "publishing", text: `${before}${uncommitted(reader)}` }]);
        }
        expect(await doctrineOf(reader, ["publishing"], selection(["bash"]))).toEqual(alone);
      }
    }
  });
});