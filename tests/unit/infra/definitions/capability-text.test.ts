import { describe, expect, test } from "bun:test";
import { joinRuns, renderCapabilitySections, renderCapabilityText, runsText, trimRuns, type CapabilityCheck } from "../../../../src/infra/definitions/capability-text.js";

const holding = (...terms: string[]): CapabilityCheck => (term) => terms.includes(term);

describe("renderCapabilityText", () => {
  test("keeps a text with no markers byte for byte", () => {
    const text = "first line\n\n  indented {{ref:x}}\ntrailing\n";
    expect(renderCapabilityText(text, holding())).toBe(text);
  });

  test("drops a block without an else when no listed term holds", () => {
    const text = "a\n{{if:skill:design}}\nload design\n{{end}}\nb";
    expect(renderCapabilityText(text, holding())).toBe("a\nb");
    expect(renderCapabilityText(text, holding("skill:design"))).toBe("a\nload design\nb");
  });

  test("keeps the first branch only when every term of one alternative holds", () => {
    const text = "a\n{{if:subagent&type:advisor|workflow}}\nask the advisor\n{{else}}\ndecide\n{{end}}\nb";
    expect(renderCapabilityText(text, holding("subagent", "type:advisor"))).toBe("a\nask the advisor\nb");
    expect(renderCapabilityText(text, holding("subagent"))).toBe("a\ndecide\nb");
    expect(renderCapabilityText(text, holding("workflow"))).toBe("a\nask the advisor\nb");
  });

  test("keeps a negated condition's branch only while its term does not hold", () => {
    const text = "{{if:subagent&!type:reviewer}}\nreview it yourself\n{{end}}";
    expect(renderCapabilityText(text, holding("subagent"))).toBe("review it yourself");
    expect(renderCapabilityText(text, holding("subagent", "type:reviewer"))).toBe("");
  });

  test.each([
    ["a nested block", "{{if:a}}\n{{if:b}}\n{{end}}\n{{end}}", /line 2 opens a block inside the block opened at line 1/],
    ["an unclosed block", "x\n{{if:a}}\ny", /opened at line 2 has no \{\{end\}\}/],
    ["an end outside a block", "x\n{{end}}", /\{\{end\}\} at line 2 is outside a block/],
    ["an else outside a block", "{{else}}", /\{\{else\}\} at line 1 is outside a block/],
    ["a second else", "{{if:a}}\n{{else}}\n{{else}}\n{{end}}", /line 3 repeats the else/],
    ["an empty term", "{{if:a|}}\n{{end}}", /line 1 names an empty term/],
    ["an empty negated term", "{{if:a&!}}\n{{end}}", /line 1 names an empty term/],
  ])("throws on %s", (_name, text, message) => {
    expect(() => renderCapabilityText(text, holding("a"))).toThrow(message);
  });
});

describe("renderCapabilitySections", () => {
  const text = [
    "{{if:section:writing}}", "WRITING:", "- a", "{{end}}", "", "---", "",
    "{{if:section:design&bash}}", "DESIGN:", "{{end}}", "{{if:!section:design&bash}}", "NO DESIGN:", "{{end}}", "", "---", "",
    "loose line",
  ].join("\n");

  test("names the section of each run, and undefined for a line in no section", () => {
    const runs = renderCapabilitySections(text, holding("section:writing", "section:design", "bash"));
    expect(runs).toEqual([
      { section: "writing", text: "WRITING:\n- a" },
      { section: "design", text: "\n\n---\n\nDESIGN:" },
      { section: undefined, text: "\n\n---\n\nloose line" },
    ]);
    expect(runsText(runs)).toBe(renderCapabilityText(text, holding("section:writing", "section:design", "bash")));
  });

  test("the text that stands in for a section that is off belongs to that section", () => {
    expect(renderCapabilitySections(text, holding("section:writing", "bash"))[1]).toEqual({ section: "design", text: "\n\n---\n\nNO DESIGN:" });
  });

  test("a chapter that its blocks left empty goes away with its rule, wherever it stands", () => {
    expect(renderCapabilityText(text, holding("section:writing"))).toBe("WRITING:\n- a\n\n---\n\nloose line");
    expect(renderCapabilityText(text, holding("section:design", "bash"))).toBe("\nDESIGN:\n\n---\n\nloose line");
    expect(renderCapabilityText("a\n\n---\n\n{{if:b}}\nb\n{{end}}", holding())).toBe("a\n");
    // An empty chapter that no block emptied is the author's own.
    expect(renderCapabilityText("a\n---\n\n---\nb", holding())).toBe("a\n---\n\n---\nb");
  });
});

describe("joinRuns", () => {
  test("puts no separator beside a part that is off, and joins neighbours of one section", () => {
    const run = (section: string, value: string) => [{ section, text: value }];
    expect(joinRuns([run("a", "1"), [], run("a", "2"), run("b", "3")], "\n")).toEqual([{ section: "a", text: "1\n2" }, { section: "b", text: "\n3" }]);
    expect(trimRuns([{ section: "a", text: "\n " }, { section: "b", text: " x\n" }, { section: "c", text: "\n" }])).toEqual([{ section: "b", text: "x" }]);
  });
});
