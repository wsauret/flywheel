import { describe, expect, test } from "bun:test";

const outputPath = new URL("../dist/index.html", import.meta.url);
const outputFile = Bun.file(outputPath);

if (!(await outputFile.exists())) {
  throw new Error("website/dist/index.html is missing. Run the Astro build before this test.");
}

const html = await outputFile.text();

describe("built site output", () => {
  test("contains the required page structure and metadata", () => {
    expect(html.match(/<h1(?:\s|>)/g)?.length ?? 0).toBe(1);
    expect(html).toContain("<header");
    expect(html).toContain("<main");
    expect(html).toContain("<footer");
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    const sectionIds = [...html.matchAll(/<section\b[^>]*\sid="([^"]+)"/g)].map((match) => match[1]);
    expect(sectionIds).toEqual([
      "workflows", "subscriptions", "durable", "recall", "models", "surfaces",
      "blocked", "profiles", "themes", "get-started",
    ]);
    const chapters = [...html.matchAll(/\shref="#([^"]+)"/g)].map((match) => match[1]);
    expect(ids).toEqual(expect.arrayContaining(chapters));
    expect(html).toContain('<link rel="canonical" href="https://flywl.sh/">');
    expect(html).toMatch(/<meta property="og:title" content="[^"]+">/);
    expect(html).toContain("Apache 2.0");
    expect(html).not.toContain("MIT");
  });

  test("keeps both header menus in chapter order and links directly to install", () => {
    const header = html.match(/<header\b[^>]*>([\s\S]*?)<\/header>/)?.[1] ?? "";
    const menus = [...header.matchAll(/<nav\b[^>]*>([\s\S]*?)<\/nav>/g)];
    expect(menus).toHaveLength(2);
    for (const [, menu] of menus) {
      const links = [...menu.matchAll(/<a\b[^>]*\shref="([^"]+)"/g)].map((match) => match[1]);
      expect(links).toEqual(["#workflows", "#subscriptions", "#recall", "#surfaces", "https://github.com/wsauret/flywheel"]);
    }
    expect(header).toContain('href="#install"');
  });

  test("lists all seven subscription providers with inline monochrome SVG marks below the section copy", () => {
    const subscriptions = html.match(/<section\b[^>]*\bid="subscriptions"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    const copyIndex = subscriptions.search(/<p\b[^>]*\bclass="body"[^>]*>/);
    const listMatch = subscriptions.match(/<ul\b[^>]*\bclass="provider-list"[^>]*>([\s\S]*?)<\/ul>/);
    expect(copyIndex).toBeGreaterThanOrEqual(0);
    expect(listMatch, "#subscriptions must contain ul.provider-list").toBeTruthy();
    expect(subscriptions.indexOf(listMatch?.[0] ?? "")).toBeGreaterThan(copyIndex);
    const list = listMatch?.[1] ?? "";
    expect(list).not.toMatch(/<(?:img|image|use)\b/);

    const items = [...list.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((match) => match[1]);
    expect(items).toHaveLength(7);
    const expectedNames = ["Claude", "ChatGPT", "GitHub Copilot", "SuperGrok", "OpenCode Go", "OMP Pass", "Fireworks Nexus"];
    const sizes = new Set<string>();
    items.forEach((item, index) => {
      const svg = item.match(/<svg\b[^>]*>[\s\S]*?<\/svg>/)?.[0] ?? "";
      expect(svg, `${expectedNames[index]} must have an inline SVG`).not.toBe("");
      sizes.add(`${svg.match(/\bwidth="([^"]+)"/)?.[1]}x${svg.match(/\bheight="([^"]+)"/)?.[1]}`);
      expect(svg).toMatch(/\baria-hidden="true"/);
      expect(svg).toMatch(/\b(?:fill|stroke)="currentColor"/);
      expect(svg).toContain("<path");
      expect(item.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "").trim()).toBe(expectedNames[index]);
    });
    expect(sizes.size).toBe(1);
  });

  test("puts the qualified comparison and methodology below the hero introduction and before install", () => {
    const hero = html.match(/<section\b[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    const summary = hero.match(/<p\b[^>]*>[\s\S]*?<\/p>/g)?.[1] ?? "";
    expect(summary).toContain("30% lower estimated API cost");
    expect(summary).toContain("22 wins, 11 losses, and 11 ties");
    expect(summary).toContain("blinded judging");
    expect(summary).toContain("with standalone subagents off");
    expect(summary).toContain("than Claude Code with Ultracode");
    expect(summary).toContain('href="https://github.com/wsauret/flywheel/blob/main/bench/findings/workflow-audit-results.md#2026-10-23-parity-run"');
    expect(hero.indexOf(summary)).toBeLessThan(hero.indexOf('id="install"'));
  });

  test("references only built font, media, and art assets", async () => {
    const cssFiles = Array.fromAsync(new Bun.Glob("**/*.css").scan({ cwd: new URL("../dist", import.meta.url).pathname }));
    const css = (await Promise.all((await cssFiles).map((path) => Bun.file(new URL(`../dist/${path}`, import.meta.url)).text()))).join("\n");
    const paths = new Set([...`${html}\n${css}`.matchAll(/["'(](?:https:\/\/flywl\.sh)?(\/(?:fonts|media|art)\/[^"')\s]+)/g)].map((match) => match[1]));

    expect(paths.size).toBeGreaterThan(0);
    for (const path of paths) {
      expect(await Bun.file(new URL(`../dist${path}`, import.meta.url)).exists(), `${path} must exist in website/dist`).toBe(true);
    }
  });

  test("shows every recorded screen before JavaScript runs, and has the data that the script loads", async () => {
    const screens = [...html.matchAll(/data-recording="([^"]+)"[^>]*>([\s\S]*?)<\/div>/g)];
    const themes = [...html.matchAll(/data-theme="([^"]+)"/g)].map((match) => `theme-${match[1]}`);
    expect(themes.length).toBeGreaterThanOrEqual(5);
    for (const [, name, firstRow] of screens) expect(firstRow, `${name} must have rows`).toContain("<span");
    for (const name of [...screens.map((match) => match[1]), ...themes, ...themes.map((theme) => `${theme}-narrow`)]) {
      expect(await Bun.file(new URL(`../dist/recordings/${name}.json`, import.meta.url)).exists(), `${name}.json must exist in website/dist`).toBe(true);
    }
  });

  test("does not contain banned marketing claims", () => {
    expect(html.match(/benchmark|state of the art|state-of-the-art|blazing|revolutionary|10x faster/gi)).toBeNull();
  });

  test("renders both install commands without hidden tab panels before JavaScript runs", () => {
    const text = html.replaceAll("<wbr>", "");
    expect(text).toContain("curl -fsSL https://github.com/wsauret/flywheel/releases/latest/download/install.sh | bash");
    expect(text).toContain("irm https://github.com/wsauret/flywheel/releases/latest/download/install.ps1 | iex");
    const panels = html.match(/<div\s[^>]*role="tabpanel"[^>]*>/g);
    expect(panels).toHaveLength(4);
    expect(panels?.filter((panel) => /\shidden\b/.test(panel))).toEqual([]);
  });

  test("404 page keeps a main landmark", async () => {
    const notFound = await Bun.file(new URL("../dist/404.html", import.meta.url)).text();
    expect(notFound).toContain("<main");
    expect(notFound.match(/<h1(?:\s|>)/g)?.length ?? 0).toBe(1);
  });
});
