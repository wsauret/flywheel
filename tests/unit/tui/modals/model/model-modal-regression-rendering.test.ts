import { arriving } from "../../../../../src/protocol/runtime/reading.js";
import { currentHeld } from "../../../../helpers/current-held.js"
import { describe, expect, test } from "bun:test";
import { markerKeyText, modelAssignmentText, modelLabelColumn, modelText, providerChainText } from "../../../../../src/tui/modals/model/model-modal-text.js";
import { contextLine } from "../../../../../src/tui/modals/model/model-modal-chrome.js";
import { displayWidth } from "../../../../../src/tui/terminal/text.js";
import { fakeRow, styledTextContent, theme } from "./_model-modal-fixtures";
import type { ModelOptionRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js";

import { roleSlot } from "../../../../../src/orchestration/config/models/role-selection.js";
import { createSignal } from "solid-js";
import { ScrollBoxRenderable, TextAttributes, TextRenderable, type Renderable } from "@opentui/core";
import type { ModelModalState } from "../../../../../src/tui/modals/model/model-modal-types.js";

test("catalog publication keeps model renderables and the top visible model after insertion", async () => {
  const [{ testRender }, { createComponent }, { ThemeProvider }, { ModelModal }] = await Promise.all([
    import("../../../../helpers/tui-render.js"), import("solid-js/web"),
    import("../../../../../src/tui/context/theme.js"), import("../../../../../src/tui/modals/model/model-modal.js"),
  ]);
  const options: ModelOptionRow[] = Array.from({ length: 284 }, (_, index) => ({
    slot: roleSlot("chat"), model: `model-${index}`, label: `model-${index}`,
    selectable: true, efforts: ["low", "high"], effort: "high",
    providers: index === 12
      ? [{ name: "Copilot", shortName: "Copilot", serving: false }, { name: "Anthropic API", shortName: "Anthropic", serving: true }]
      : [{ name: "ChatGPT", shortName: "ChatGPT", serving: false }],
  }));
  const [state, setState] = createSignal<ModelModalState>({
    view: { kind: "models" }, scope: "defaults", contentScope: "defaults", scopeToggleAvailable: false,
    assignmentItems: [], modelOptions: options, highestInputPrice: 0,
    query: "model", pendingEfforts: new Map(), cursor: 12, navigationRevision: 0, reading: currentHeld<unknown>(null), confirmReset: false,
  });
  const selections: number[] = [];
  const result = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() { return createComponent(ModelModal, { get state() { return state(); }, onRetry() {}, onClose() {}, onToggleFast() {}, onSelect(index) { selections.push(index); } }); },
  }), { width: 90, height: 28 });
  const nodes = (): Renderable[] => {
    const all: Renderable[] = [result.renderer.root];
    for (let i = 0; i < all.length; i++) all.push(...all[i]!.getChildren());
    return all;
  };
  try {
    await result.renderOnce();
    expect(result.captureCharFrame()).toContain("Providers: Copilot → Anthropic API");
    const initialFrame = result.captureCharFrame();
    expect(initialFrame).toMatch(/Search: model +★ default  ● current/);
    expect(initialFrame.indexOf("Providers:")).toBeGreaterThan(initialFrame.indexOf("Cached input"));
    expect(initialFrame.indexOf("Providers:")).toBeLessThan(initialFrame.indexOf("↑↓ select"));
    const providerText = nodes().find((node): node is TextRenderable => node instanceof TextRenderable && node.plainText.startsWith("Providers:"))!;
    const footerText = nodes().find((node): node is TextRenderable => node instanceof TextRenderable && node.plainText.includes("bksp edit"))!;
    const providerChunk = (text: string) => providerText.content.chunks.find((chunk) => chunk.text === text)!;
    expect(providerChunk("Copilot").fg).toEqual(footerText.fg);
    expect(providerChunk("Anthropic API").fg).not.toEqual(footerText.fg);
    expect(providerText.attributes).toBe(0);
    const writes = new Set<TextRenderable>();
    for (const node of nodes()) {
      if (!(node instanceof TextRenderable)) continue;
      let prototype = Object.getPrototypeOf(node);
      let descriptor: PropertyDescriptor | undefined;
      while (prototype && !descriptor) {
        descriptor = Object.getOwnPropertyDescriptor(prototype, "content");
        prototype = Object.getPrototypeOf(prototype);
      }
      if (!descriptor?.set) throw new Error("TextRenderable has no content setter");
      const content = descriptor;
      Object.defineProperty(node, "content", {
        configurable: true,
        get: () => content.get?.call(node),
        set: (value) => { writes.add(node); content.set?.call(node, value); },
      });
    }
    setState((previous) => ({ ...previous, cursor: 13 }));
    await result.renderOnce();
    expect(result.captureCharFrame()).toContain("Providers: ChatGPT");
    expect(result.captureCharFrame()).not.toContain("Copilot → Anthropic API");
    expect([...writes].filter((node) => node.plainText.includes("model-"))).toHaveLength(2);
    setState((previous) => ({ ...previous, cursor: 12 }));
    await result.renderOnce();
    const before = nodes().find((node) => node instanceof TextRenderable && node.plainText.includes("model-12"));
    const scroll = nodes().find((node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable)!;
    scroll.scrollTo(8);
    await result.renderOnce();
    const top = scroll.scrollTop;
    setState((previous) => ({ ...previous, cursor: 13, modelOptions: [{ ...options[0]!, model: "new-model", label: "new-model" }, ...options.map((option) => ({ ...option }))] }));
    await result.renderOnce();
    expect(nodes().find((node) => node instanceof TextRenderable && node.plainText.includes("model-12")) === before).toBe(true);
    expect(scroll.scrollTop).toBe(top + 1);
    expect(result.captureCharFrame()).toContain("Search: model");
    expect(result.captureCharFrame()).not.toContain("Loading");
    const lines = result.captureCharFrame().split("\n");
    const line = lines.findIndex((value) => value.includes("model-12"));
    await result.mockMouse.click(lines[line]!.indexOf("model-12"), line);
    expect(selections).toEqual([13]);
    setState((previous) => ({
      ...previous, cursor: 33,
      modelOptions: [...previous.modelOptions.slice(0, 10),
        ...Array.from({ length: 20 }, (_, index) => ({ ...options[0]!, model: `insert-${index}`, label: `insert-${index}` })),
        ...previous.modelOptions.slice(10)],
    }));
    await result.renderOnce();
    expect(result.captureCharFrame()).toContain("model-12");
    expect(scroll.scrollTop).toBe(33 - scroll.viewport.height + 1);
    setState((previous) => ({ ...previous, cursor: 32, modelOptions: previous.modelOptions.filter((row) => row.model !== "model-12") }));
    await result.renderOnce();
    expect(nodes().includes(before!)).toBe(false);
    expect(result.captureCharFrame()).toContain("model-11");
    result.resize(40, 24);
    setState((previous) => ({
      ...previous, scope: "session", contentScope: "session", scopeToggleAvailable: true, cursor: previous.modelOptions.length - 1,
      pendingEfforts: new Map([["model-283", "low"]]), highestInputPrice: 1,
      modelOptions: previous.modelOptions.map((row) => ({
        ...row,
        current: row.model === "model-283",
        roleDefault: row.model === "model-283",
        cost: { input: 1, output: 5 },
        providers: ["ChatGPT Subscription", "GitHub Copilot", "OpenAI API Key", "OpenRouter", "DeepSeek API"].map((name) => ({ name, shortName: name, serving: false })),
      })),
    }));
    await result.renderOnce();
    await Bun.sleep(0);
    await result.renderOnce();
    const wrappedFrame = result.captureCharFrame();
    expect(wrappedFrame).toMatch(/> model-283\s+Low/);
    expect(wrappedFrame).not.toContain("★");
    expect(wrappedFrame).not.toContain("home/end");
    expect(wrappedFrame).toContain("Providers: ChatGPT Subscription");
    expect(wrappedFrame).toContain("DeepSeek API");
    expect(wrappedFrame).toContain("Input");
    expect(wrappedFrame).toContain("$1 / 1M");
    expect(wrappedFrame).toContain("━●");
    const narrowLines = wrappedFrame.split("\n");
    const providerLines = narrowLines.filter((frameLine) => /Providers:|→|Key →/.test(frameLine) && !frameLine.includes("←→"));
    expect(providerLines.map((providerLine) => providerLine.replaceAll("│", "").trim()).join(" ").replace(/\s+/g, " "))
      .toContain("Providers: ChatGPT Subscription → GitHub Copilot → OpenAI API Key → OpenRouter → DeepSeek API");
    const lastRow = narrowLines.findIndex((frameLine) => frameLine.includes("> model-283"));
    await result.mockMouse.click(narrowLines[lastRow]!.indexOf("model-283"), lastRow);
    expect(selections.at(-1)).toBe(state().modelOptions.length - 1);
    setState((previous) => ({
      ...previous, query: "model-283", modelOptions: previous.modelOptions.filter((row) => row.model === "model-283"), cursor: 0, navigationRevision: 0,
    }));
    await result.renderOnce();
    expect(result.captureCharFrame()).toContain("Search: model-283");
    expect(result.captureCharFrame()).toMatch(/> model-283\s+Low/);
    setState((previous) => ({ ...previous, query: "missing", modelOptions: [], cursor: 0 }));
    await result.renderOnce();
    const emptyFrame = result.captureCharFrame();
    expect(emptyFrame).toContain("No matching models.");
    for (const frame of [wrappedFrame, emptyFrame]) {
      for (const shortcut of ["ctrl+g scope", "enter confirm", "←→ effort", "↑↓", "bksp edit", "esc close"]) {
        expect(frame).toContain(shortcut);
      }
    }
    // The compact assignment row is still wider than a 40 column frame, so
    // its hints wrap, each whole, and the frame stays on screen (PI-INTERACTION-192).
    const targets: string[] = [];
    setState((previous) => ({
      ...previous, view: { kind: "assignments" }, query: "", cursor: 1,
      scopeChoices: ["This session", "New sessions", "Both"].map((label) => ({
        label, selected: label === "This session", waiting: false, select: () => { targets.push(label); },
      })),
      assignmentItems: [{ kind: "available", depth: 0 }, { kind: "assignment", row: fakeRow("reviewer", "Reviewer"), depth: 0, disclosure: { id: "reviewer", interaction: "primary-and-disclosure", expanded: true } }],
    }));
    await result.renderOnce();
    const assignmentFrame = result.captureCharFrame();
    const linesByRow = assignmentFrame.split("\n");
    const both = linesByRow.findIndex((frameLine) => frameLine.includes("Both"));
    expect(both).toBeGreaterThanOrEqual(0);
    await result.mockMouse.click(linesByRow[both]!.indexOf("Both"), both);
    expect(targets).toEqual(["Both"]);
    const available = linesByRow.findIndex((frameLine) => frameLine.includes("Available models"));
    expect(available).toBeGreaterThan(both);
    await result.mockMouse.click(linesByRow[available]!.indexOf("Available models"), available);
    expect(selections.at(-1)).toBe(0);
    for (const shown of ["enter edit", "space collapse", "ctrl+r reset", "esc close", "╰"]) expect(assignmentFrame).toContain(shown);
  } finally { result.renderer.destroy(); }
});
test("the picker says it is loading, then opens with the current row in view", async () => {
  const [{ testRender }, { createComponent }, { ThemeProvider }, { ModelModal }] = await Promise.all([
    import("../../../../helpers/tui-render.js"), import("solid-js/web"),
    import("../../../../../src/tui/context/theme.js"), import("../../../../../src/tui/modals/model/model-modal.js"),
  ]);
  const options: ModelOptionRow[] = Array.from({ length: 160 }, (_, index) => ({
    slot: roleSlot("chat"), model: `model-${index}`, label: `model-${index}`,
    selectable: true, efforts: ["low", "high"], effort: "high", current: index === 50, providers: [],
  }));
  const [state, setState] = createSignal<ModelModalState>({
    view: { kind: "models", displayLabel: "build", direct: true }, scope: "session", contentScope: "session", scopeToggleAvailable: false,
    assignmentItems: [], modelOptions: [], highestInputPrice: 0, query: "", pendingEfforts: new Map(), cursor: 0, navigationRevision: 0, reading: arriving<never>(undefined), confirmReset: false,
  });
  const result = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() { return createComponent(ModelModal, { get state() { return state(); }, onRetry() {}, onClose() {}, onToggleFast() {}, onSelect() {} }); },
  }), { width: 100, height: 30 });
  try {
    await result.renderOnce();
    const loadingFrame = result.captureCharFrame();
    expect(loadingFrame).toContain("Loading the models...");
    expect(loadingFrame).not.toContain("No models available.");
    // The rows replace the shorter loading list in a later frame, as the runtime's reply does.
    setState((previous) => ({ ...previous, modelOptions: options, cursor: 50, reading: currentHeld<unknown>(null) }));
    await result.renderOnce();
    expect(result.captureCharFrame()).toMatch(/> model-50\s/);
    expect(result.captureCharFrame()).not.toContain("model-159");
  } finally { result.renderer.destroy(); }
});
test.each([100, 60, 40])("the Fast line explains availability and keeps the layout at %d columns", async (width) => {
  const [{ testRender }, { createComponent }, { ThemeProvider }, { ModelModal }] = await Promise.all([
    import("../../../../helpers/tui-render.js"), import("solid-js/web"),
    import("../../../../../src/tui/context/theme.js"), import("../../../../../src/tui/modals/model/model-modal.js"),
  ]);
  const providers = ["ChatGPT Subscription", "OpenAI API Key", "OpenRouter", "DeepSeek API"].map((name, index) => ({ name, shortName: name, serving: index === 0 }));
  const option = { slot: roleSlot("chat"), selectable: true, efforts: ["low", "high"], effort: "high", providers, cost: { input: 4, output: 25 } } as const;
  const options: ModelOptionRow[] = [
    { ...option, model: "plain", label: "plain" },
    { ...option, model: "described", label: "described", fastProviders: [{ name: "OpenRouter", shortName: "OpenRouter", serving: true }], fast: { description: "2x speed, increased usage", cost: { input: 8, cacheRead: 0.8, output: 50 } } },
    { ...option, model: "priced", label: "priced", fast: { cost: { input: 8, output: 50 } } },
  ];
  const [state, setState] = createSignal<ModelModalState>({
    view: { kind: "models", displayLabel: "build", direct: true }, scope: "session", contentScope: "session", scopeToggleAvailable: false,
    assignmentItems: [], modelOptions: options, highestInputPrice: 8, query: "", pendingEfforts: new Map(), cursor: 0, navigationRevision: 0, reading: currentHeld<unknown>(null), confirmReset: false,
  });
  let toggles = 0;
  const result = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() { return createComponent(ModelModal, { get state() { return state(); }, onRetry() {}, onClose() {}, onSelect() {}, onToggleFast() { toggles += 1; } }); },
  }), { width, height: 40 });
  const text = (part: string): TextRenderable => {
    const all: Renderable[] = [result.renderer.root];
    for (let i = 0; i < all.length; i++) all.push(...all[i]!.getChildren());
    return all.find((node): node is TextRenderable => node instanceof TextRenderable && node.plainText.includes(part))!;
  };
  const stateColor = (part: string) => text(part).content.chunks[0]!.fg;
  const frame = async (change: Partial<ModelModalState>): Promise<string> => {
    setState((previous) => ({ ...previous, ...change }));
    await result.renderOnce();
    return result.captureCharFrame();
  };
  // Where the prices, the providers, and the key hints start, and the whole height.
  const places = (content: string) => ["Cached input", "Providers:", "↑↓", "╰"].map((part) => content.split("\n").findIndex((line) => line.includes(part)));
  const words = (content: string) => content.replaceAll("│", " ").replace(/\s+/g, " ");
  try {
    await result.renderOnce();
    const profiles = [{ id: "default", displayName: "Home" }, { id: "work", displayName: "Work" }];
    const auth = {
      providers: [], warnings: [],
      profile: { ...profiles[0]!, source: "environment" as const, availableProfiles: profiles },
      subscriptionSpendConsent: { kind: "available" as const, profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
    };
    const named = await frame({ auth });
    expect(text("Effort: build").plainText).toBe("Effort: build");
    expect(named).not.toContain("Home");
    const spans = result.captureSpans().lines.flatMap(line => line.spans);
    expect(spans.find(span => span.text.includes("Effort: build"))?.fg).toEqual(text("> plain").content.chunks[0]?.fg);
    const plain = await frame({ cursor: 0, auth: { ...auth, profile: { ...auth.profile, availableProfiles: profiles.slice(0, 1) } } });
    expect(plain).not.toContain("Home");
    expect(words(plain)).toContain("Fast: Not available for this model");
    expect(plain).not.toContain("Fast o");
    expect(plain).not.toContain("tab fast");
    expect(plain).toContain("$4 / 1M");

    const off = await frame({ cursor: 1 });
    expect(off).toContain("› Fast off");
    expect(words(off)).toContain("2x speed, increased usage");
    expect(off).toContain("tab fast");
    expect(off).toContain("$4 / 1M");
    expect(stateColor("› Fast off")).toEqual(text("esc close").fg);
    expect(places(off)).toEqual(places(plain));
    const providerColor = text("Providers:").content.chunks[1]?.fg;
    expect(text("Providers:").content.chunks.at(-1)?.fg).not.toEqual(providerColor);
    const line = off.split("\n").findIndex((row) => row.includes("Fast off"));
    await result.mockMouse.click(off.split("\n")[line]!.indexOf("Fast"), line);
    expect(toggles).toBe(1);

    const on = await frame({ pendingSpeed: "fast" });
    expect(on).toContain("» Fast on");
    expect(stateColor("» Fast on")).not.toEqual(text("esc close").fg);
    expect(text("$8 / 1M").plainText).toMatch(/^\$8 \/ 1M +\$0\.80 \/ 1M +\$50 \/ 1M/);
    expect(on).not.toContain("$4 / 1M");
    expect(places(on)).toEqual(places(plain));
    expect(on).toContain("Providers: OpenRouter");
    expect(text("Providers:").content.chunks.at(-1)?.fg).toEqual(providerColor);

    // Without words from the provider, the line states the price at the other speed.
    const priced = await frame({ cursor: 2 });
    expect(words(priced)).toContain("» Fast on · standard is $4 in, $25 out");
    expect(words(await frame({ pendingSpeed: "standard" }))).toContain("› Fast off · faster at $8 in, $50 out");
    expect(places(priced)).toEqual(places(plain));

    // A model without Fast keeps its standard price even with a saved Fast preference.
    expect(await frame({ cursor: 1, pendingSpeed: undefined, modelOptions: options.map((row) => ({ ...row, speed: "fast" as const })) })).toContain("» Fast on");
    const without = await frame({ cursor: 0 });
    expect(without).not.toContain("Fast o");
    expect(without).toContain("$4 / 1M");
    expect(words(await frame({ modelOptions: [{ ...options[0]!, speed: "fast" }] }))).toContain("Fast: Not available for this model");
    expect(await frame({ modelOptions: [options[0]!] })).not.toContain("Fast:");

    // On a short terminal the list and the Fast text give up lines, never the heading, the scope, the prices, or a hint.
    result.resize(width, 24);
    const many = Array.from({ length: 20 }, (_, index) => ({ ...options[2]!, model: `priced-${index}`, label: `priced-${index}` }));
    await frame({ modelOptions: many, cursor: 0, scopeToggleAvailable: true });
    const short = await frame({});
    for (const shown of ["Effort: build", "This session only.", "> priced-0", "› Fast off", "$4 / 1M", "Providers:", "tab fast", "ctrl+g scope", "esc close", "╰──"]) expect(short).toContain(shown);
    if (width === 100) expect(short).toContain("faster at $8 in, $50 out");
  } finally { result.renderer.destroy(); }
});
describe("model modal rendering structure", () => {
  test("profile picker context only states the skipped model", () => {
    expect(contextLine({
      view: { kind: "models" }, scope: "session", contentScope: "session", profileOwned: true, savedModel: "lost-model",
      scopeToggleAvailable: false, assignmentItems: [], modelOptions: [], highestInputPrice: 0,
      query: "", pendingEfforts: new Map(), cursor: 0, navigationRevision: 0, reading: currentHeld<unknown>(null), confirmReset: false,
    })).toBe("Saved: lost-model");
  });

  test("an assignment says fast after its effort only while the serving route runs fast", () => {
    const row = { ...fakeRow("chat", "Chat"), matchesInheritedPair: true, model: "gpt-6.3-astra", effort: "medium", speed: "fast" } as const;
    const text = modelAssignmentText({ ...row, runsFast: true }, false, theme, 12, 52);
    expect(styledTextContent(text)).toEndWith("gpt-6.3-astra Medium fast");
    expect(text.chunks.find((chunk) => chunk.text.includes("fast"))?.fg).toEqual(theme.textSubtle);
    expect(styledTextContent(modelAssignmentText(row, false, theme, 12, 52))).toEndWith("gpt-6.3-astra Medium");
    // The label yields space, so the speed is never cut.
    expect(styledTextContent(modelAssignmentText({ ...row, runsFast: true }, false, theme, 12, 30))).toEndWith("gpt-6.3-astra Medium fast");
  });

  test("reviewer subtype picker shows the inherited model and effort", () => {
    const row: ModelOptionRow = {
      slot: roleSlot("reviewer-design"),
      model: null,
      label: "Reviewer default",
      inheritModel: "gpt-6.1-sol",
      efforts: ["low", "medium"],
      effort: "low",
      selectable: true,
      inherit: true,
      current: true,
      providers: [],
    };
    const content = styledTextContent(modelText(row, false, theme, 80));

    expect(content).toContain("Reviewer default");
    expect(content).toContain("gpt-6.1-sol");
    expect(content).toMatch(/■□\s+Low/);
    const compact = modelText(row, true, theme, 26);
    expect(styledTextContent(compact)).toContain("Reviewer default");
    expect(styledTextContent(compact)).toContain("Low");
    expect(displayWidth(styledTextContent(compact))).toBeLessThanOrEqual(26);
    expect(compact.chunks.find((chunk) => chunk.text.includes("Reviewer default"))?.fg).toEqual(theme.primary);
    expect(compact.chunks.find((chunk) => chunk.text.includes("Low"))?.fg).toEqual(theme.textMuted);
  });

  test("Adaptive fills the last meter cell and keeps effort labels and markers aligned", () => {
    const row: ModelOptionRow = {
      slot: roleSlot("chat"),
      model: "gpt-6.3-astra",
      label: "gpt-6.3-astra",
      selectable: true,
      current: true,
      roleDefault: true,
      efforts: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      effort: "adaptive",
      providers: [],
    };
    const fixed: ModelOptionRow = {
      slot: row.slot, model: "gemini-4-hydrogen", label: "gemini-4-hydrogen", selectable: true,
      efforts: ["low", "medium", "high", "xhigh"], effort: "high", providers: [],
    };
    const column = modelLabelColumn([row, fixed]);
    const max = modelText(row, true, theme, 52, column, "max");
    expect(styledTextContent(max)).toEndWith("■■■■■□  Max      ★ ●");
    expect(max.chunks.find((chunk) => chunk.text === "■■■■■")?.fg).toEqual(theme.primary);
    expect(max.chunks.find((chunk) => chunk.text.trim() === "□")?.fg).toEqual(theme.textMuted);
    const adaptive = modelText({ ...row, effort: "max" }, true, theme, 52, column, "adaptive");
    expect(styledTextContent(adaptive)).toEndWith("■■■■■■  Adaptive ★ ●");
    // The widest effort name and both markers still leave whole model names at the picker's full width.
    expect(styledTextContent(modelText(fixed, false, theme, 52, column))).toContain("gemini-4-hydrogen  ■");
    expect(adaptive.chunks.find((chunk) => chunk.text === "■■■■■■")?.fg).toEqual(theme.primary);
    expect(adaptive.chunks.find((chunk) => chunk.text.includes("Adaptive"))?.fg).toEqual(theme.primary);
    const saved = modelText(row, false, theme, 57, column);
    const fixedText = modelText(fixed, false, theme, 57, column);
    const high = styledTextContent(fixedText);
    expect(high).toMatch(/■■■□\s+High/);
    expect(fixedText.chunks.find((chunk) => chunk.text === "■■■")?.fg).toEqual(theme.text);
    expect(fixedText.chunks.find((chunk) => chunk.text.trim() === "□")?.fg).toEqual(theme.textMuted);
    expect(styledTextContent(saved)).toEndWith("■■■■■■  Adaptive ★ ●");
    expect(saved.chunks.find((chunk) => chunk.text === "■■■■■■")?.fg).toEqual(theme.text);
    expect(styledTextContent(saved).indexOf("■")).toBe(high.indexOf("■"));
    expect(styledTextContent(saved).indexOf("Adaptive")).toBe(high.indexOf("High"));
    const compact = modelText(row, true, theme, 22, column);
    expect(styledTextContent(compact)).toBe("> gpt-6.3-... Adaptive");
    const compactHigh = styledTextContent(modelText(fixed, false, theme, 22, column));
    expect(compactHigh.indexOf("High")).toBe(styledTextContent(compact).indexOf("Adaptive"));
  });

  test("a model that offers Fast has one mark after its effort, in one column, that shows whether Fast is on", () => {
    const option = { slot: roleSlot("chat"), selectable: true, efforts: ["low", "high"], effort: "high", providers: [] } as const;
    const quick: ModelOptionRow = { ...option, model: "quick", label: "quick", current: true, fast: {} };
    const plain: ModelOptionRow = { ...option, model: "plain", label: "plain", current: true };
    const effortless: ModelOptionRow = { ...option, model: "effortless", label: "effortless", efforts: [], fast: {} };
    const column = modelLabelColumn([quick, plain, effortless]);
    const row = (of: ModelOptionRow, speed?: "fast" | "standard", width = 52) => modelText(of, false, theme, width, column, undefined, speed);
    const mark = (text: ReturnType<typeof row>) => text.chunks.find((chunk) => /[›»]/.test(chunk.text));

    expect(styledTextContent(row(quick))).toEndWith("High   › ●");
    expect(mark(row(quick))?.fg).toEqual(theme.textMuted);
    expect(styledTextContent(row(quick, "fast"))).toEndWith("High   » ●");
    expect(mark(row(quick, "fast"))?.fg).toEqual(theme.primary);
    expect(styledTextContent(row({ ...quick, speed: "fast" }))).toContain("»");
    expect(styledTextContent(row({ ...quick, speed: "fast" }, "standard"))).toContain("›");
    // A model without Fast has no mark and keeps its column, and a model without an effort keeps its mark in it.
    expect(mark(row(plain, "fast"))).toBeUndefined();
    expect(styledTextContent(row(plain)).indexOf("●")).toBe(styledTextContent(row(quick)).indexOf("●"));
    expect(styledTextContent(row(effortless)).indexOf("›")).toBe(styledTextContent(row(quick)).indexOf("›"));
    for (const of of [quick, plain, effortless]) expect(displayWidth(styledTextContent(row(of, "fast", 26)))).toBeLessThanOrEqual(26);
    expect(mark(row(quick, "fast", 26))).toBeUndefined();
    // The key names Fast only for a list that offers it.
    expect(styledTextContent(markerKeyText(theme, true))).toBe(" » fast  ★ default  ● current");
    expect(styledTextContent(markerKeyText(theme, false))).toBe(" ★ default  ● current");
  });

  test("tagged and untagged rows keep one meter column when long labels must truncate", () => {
    const rows: ModelOptionRow[] = [
      { slot: roleSlot("chat"), model: "a-very-long-model-identifier-that-overflows", label: "a-very-long-model-identifier-that-overflows", selectable: true, efforts: ["low", "medium", "high"], effort: "medium", providers: [] },
      { slot: roleSlot("chat"), model: "gpt-6.1-sol", label: "gpt-6.1-sol", selectable: true, roleDefault: true, current: true, efforts: ["low", "medium", "high"], effort: "high", providers: [] },
    ];
    const column = modelLabelColumn(rows);
    const rendered = rows.map((row) => styledTextContent(modelText(row, false, theme, 48, column)));

    expect(new Set(rendered.map((text) => text.indexOf("■"))).size).toBe(1);
    expect(rendered[0]!.indexOf("■")).toBe(30);
    expect(rendered[1]).toEndWith("High   ★ ●");
    for (const text of rendered) expect(displayWidth(text)).toBeLessThanOrEqual(48);
    const compact = modelText(rows[1]!, true, theme, 26, column, "low");
    expect(styledTextContent(compact)).toMatch(/^> gpt-6\.1-sol\s+Low   $/);
    expect(displayWidth(styledTextContent(compact))).toBe(26);
    expect(compact.chunks.find((chunk) => chunk.text === "gpt-6.1-sol")?.fg).toEqual(theme.text);
    expect(compact.chunks.find((chunk) => chunk.text.includes("Low"))?.fg).toEqual(theme.primary);
  });

  test("an unavailable reason does not hide model names across the picker", () => {
    const rows: ModelOptionRow[] = [
      { slot: roleSlot("chat"), model: "gpt-6.1-sol", label: "gpt-6.1-sol", selectable: true, efforts: ["low", "medium", "high"], effort: "medium", providers: [] },
      {
        slot: roleSlot("chat"),
        model: "gpt-5.4",
        label: "gpt-5.4",
        selectable: false,
        current: true,
        roleDefault: true,
        reason: "not available from any enabled provider; configure it in /auth",
        efforts: ["low", "medium", "high"],
        effort: "medium",
        providers: [],
      },
    ];
    const column = modelLabelColumn(rows);
    const rendered = rows.map((row) => styledTextContent(modelText(row, false, theme, 52, column)));

    expect(rendered[0]).toContain("gpt-6.1-sol");
    expect(rendered[1]).toContain("gpt-5.4");
    expect(rendered[1]).toContain("not available");
    for (const text of rendered) expect(displayWidth(text)).toBeLessThanOrEqual(52);
    const compact = modelText(rows[1]!, true, theme, 26, column);
    expect(styledTextContent(compact)).toContain("gpt-5.4");
    expect(styledTextContent(compact)).toContain("not avai");
    expect(styledTextContent(compact)).not.toContain("Medium");
    expect(displayWidth(styledTextContent(compact))).toBeLessThanOrEqual(26);
    expect(compact.chunks.find((chunk) => chunk.text === "gpt-5.4")?.fg).toEqual(theme.textMuted);
    expect(compact.chunks.find((chunk) => chunk.text.includes("not avai"))?.fg).toEqual(theme.warning);
  });

  test("Chat uses a bold heading label and retains its aligned model and selection", () => {
    const row = {
      slot: roleSlot("chat"),
      label: "Chat",
      model: "claude-sonnet-4.5",
      effort: "low",
      modelSource: "explicit",
      matchesInheritedPair: false,
      configured: { kind: "absent" },
    } as const;
    const text = modelAssignmentText(row, true, theme, 12, 52, "heading");
    const content = styledTextContent(text);

    expect(content.length).toBeLessThanOrEqual(52);
    expect(content).toStartWith(">Chat");
    expect(text.chunks[1]!.attributes! & TextAttributes.BOLD).toBe(TextAttributes.BOLD);
    expect(text.chunks[0]!.fg).toEqual(theme.primary);
    const persona = styledTextContent(modelAssignmentText({ ...row, slot: roleSlot("explorer"), label: "Explorer" }, false, theme, 12, 52));
    expect(content.indexOf("claude-sonnet-4.5")).toBe(persona.indexOf("claude-sonnet-4.5"));
    expect(styledTextContent(modelAssignmentText(row, false, theme, 12, 52, "heading"))).toStartWith(" Chat");
    expect(content).toContain("claude-sonnet-4.5");
    expect(content).toContain("Low");
  });

  /** The Models list at a terminal width. A role that `models` does not name runs on gpt-6.3-astra. */
  async function assignmentFrame(models: ReadonlyMap<string, string>, width: number, scope: ModelModalState["scope"]): Promise<string> {
    const [{ testRender }, { createComponent }, { ThemeProvider }, { ModelModal }] = await Promise.all([
      import("../../../../helpers/tui-render.js"), import("solid-js/web"),
      import("../../../../../src/tui/context/theme.js"), import("../../../../../src/tui/modals/model/model-modal.js"),
    ]);
    const row = (roleId: string, label: string, effort: "low" | "medium" | "xhigh") =>
      ({ ...fakeRow(roleId, label), model: models.get(roleId) ?? "gpt-6.3-astra", effort });
    const state: ModelModalState = {
      view: { kind: "assignments" }, scope, contentScope: scope, scopeToggleAvailable: false, modelOptions: [], highestInputPrice: 0,
      query: "", pendingEfforts: new Map(), cursor: 0, navigationRevision: 0, reading: currentHeld<unknown>(null), confirmReset: false,
      assignmentItems: [
        { kind: "assignment", row: row("chat", "Chat", "medium"), depth: 0 },
        { kind: "assignment", row: row("reviewer", "Reviewer", "xhigh"), depth: 1, disclosure: { id: "reviewer", interaction: "primary-and-disclosure", expanded: true } },
        { kind: "assignment", row: row("reviewer-design", "Design", "low"), depth: 2 },
        { kind: "assignment", row: row("explorer", "Explorer", "low"), depth: 1 },
        { kind: "assignment", row: row("title-generation", "Title Generation", "low"), depth: 1 },
        { kind: "assignment", row: row("script-model-call", "Script Model Calls", "medium"), depth: 1 },
      ],
    };
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() { return createComponent(ModelModal, { state, onRetry() {}, onClose() {}, onToggleFast() {}, onSelect() {} }); },
    }), { width, height: 30 });
    try {
      await result.renderOnce();
      return result.captureCharFrame();
    } finally { result.renderer.destroy(); }
  }

  /** The column where the model of each row starts, in the order of the rows. */
  const modelColumns = (frame: string) => frame.split("\n").map((line) => line.search(/gpt-|claude-/)).filter((column) => column >= 0);

  test("a long model leaves every role name whole", async () => {
    const long = "deepseek-v4.1-flash-1214";
    const frame = await assignmentFrame(new Map([["title-generation", long], ["script-model-call", long]]), 65, "session");
    expect(frame).toMatch(/Title Generation +deepseek-v4\.1-flash-1214 Low +│/);
    expect(frame).toMatch(/Script Model Calls +deepseek-v4\.1-flash-1214 Medium +│/);
  });

  test.each([["session", 80], ["session", 60], ["session", 54], ["session", 50], ["session", 47], ["workflow", 100], ["workflow", 70]] as const)("every %s assignment starts its model in one column at %i terminal columns", async (scope, width) => {
    const models = new Map([["reviewer", "gpt-6.2-sol"], ["reviewer-design", "gpt-6.2-sol"], ["explorer", "gpt-6-luna"]]);
    const columns = modelColumns(await assignmentFrame(models, width, scope));
    expect(columns).toHaveLength(6);
    expect(new Set(columns).size).toBe(1);
  });

  test("a model name too long for the column takes the space of its own label only", async () => {
    const columns = modelColumns(await assignmentFrame(new Map([["explorer", "claude-opus-5.5-preview-1101"]]), 47, "session"));
    expect(columns).toHaveLength(6);
    const [chat, reviewer, design, explorer, title, script] = columns;
    expect([reviewer, design, title, script]).toEqual([chat, chat, chat, chat]);
    expect(explorer).toBeLessThan(chat!);
  });

  test("assignment labels truncate on grapheme and terminal-column boundaries", () => {
    const content = styledTextContent(modelAssignmentText({
      slot: roleSlot("explorer"),
      label: "審査🚀 Implementation Spec",
      model: "gpt-6.1-sol",
      effort: "medium",
      modelSource: "inherited",
      matchesInheritedPair: true,
      configured: { kind: "absent" },
    }, false, theme, 26, 46));

    expect(content).toBe("  審査🚀 Implementation ... gpt-6.1-sol Medium");
    expect(displayWidth(content)).toBe(46);
  });

  test("unresolved assignment rows wait for scoped auth before naming a missing provider", () => {
    const content = styledTextContent(modelAssignmentText({
      slot: roleSlot("chat"),
      label: "Chat",
      model: "powerful",
      effort: "medium",
      modelSource: "default",
      matchesInheritedPair: true,
      configured: { kind: "absent" },
    }, false, theme, 12, 52));

    expect(content).toContain("checking provider models");
    expect(content).not.toContain("powerful");
    expect(content).not.toContain("Medium");
    expect(content).not.toContain("default");
  });

  test("configured auth with unsettled discovery never renders as disconnected", () => {
    const content = styledTextContent(modelAssignmentText({
      slot: roleSlot("chat"), label: "Chat", model: "powerful", effort: "medium",
      modelSource: "default",
      matchesInheritedPair: true,
      configured: { kind: "absent" },
    }, false, theme, 12, 52, "heading", {
      providers: [{
        providerId: "chatgpt", kind: "subscription", source: "oauth", expired: false,
        configured: true, modelCapable: true, loginMethod: "browser-auth", statusRank: 10,
        group: "model", accounts: [], displayName: "ChatGPT",
      }],
      warnings: [],
      profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [] },
      subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
    }));

    expect(content).toContain("checking provider models");
    expect(content).not.toContain("no provider connected");
  });

  test("the provider chain names every provider in full and shows only the serving one in the accent color", () => {
    const chunks = (serving: string | undefined) => providerChainText(
      ["ChatGPT Subscription", "OpenAI API Key"].map((name) => ({ name, shortName: name, serving: name === serving })), theme,
    ).chunks;
    expect(chunks("OpenAI API Key").map((chunk) => [chunk.text, chunk.fg])).toEqual([
      ["Providers: ", theme.textMuted], ["ChatGPT Subscription", theme.textMuted], [" → ", theme.textMuted], ["OpenAI API Key", theme.accent],
    ]);
    expect(chunks(undefined).every((chunk) => chunk.fg === theme.textMuted)).toBe(true);
    expect(providerChainText([], theme).chunks.map((chunk) => [chunk.text, chunk.fg])).toEqual([["Providers: None available", theme.textMuted]]);
  });

  test("a default row shows the supplied label and marker without the model id, pricing, provider or catalog", () => {
    const row: ModelOptionRow = {
      slot: roleSlot("reviewer"), model: "minimax-m2.5-free", label: "minimax-m2.5", tier: "cheap",
      selectable: true, roleDefault: true, efforts: ["low", "medium", "high"], effort: "medium",
      cost: { input: 36, output: 180 }, catalogProvenance: "models-dev-archive",
      providers: [{ name: "Provider One", shortName: "One", serving: true }],
    };
    expect(modelLabelColumn([row]).labelWidth).toBe(row.label.length);
    expect(styledTextContent(modelText(row, false, theme, 52))).toMatch(/^  minimax-m2\.5  ■■□ +Medium ★$/);
  });
});
