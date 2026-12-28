import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  fontTipMessage,
  getFontStatus,
  installBundledFont,
} from "../../../../src/infra/environment/font-installer.js";
import type { AccountDirectories } from "../../../../src/infra/platform/files/directory-authorities.js";
import { FLYWHEEL_DIR_NAME } from "../../../../src/infra/platform/files/project-state-directory.js";
import { fakeOwnedCommandRunner } from "../../../helpers/owned-command-fake.js";
import { temporaryDirectories } from "../../../helpers/directories.js";

const FONT_FILES = [
  "MonaspaceArgon-Regular.otf",
  "MonaspaceArgon-Bold.otf",
  "MonaspaceArgon-Italic.otf",
  "MonaspaceArgon-BoldItalic.otf",
] as const;

const tempDir = temporaryDirectories();

/** The account authorities a case publishes for its own temporary home, so the
 *  font directories and the global config never reach the developer's account. */
function account(accountHome: string): AccountDirectories {
  return { accountHome, userDataRoot: join(accountHome, FLYWHEEL_DIR_NAME) };
}

async function seedSource(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const file of FONT_FILES) await writeFile(join(dir, file), file);
}

describe("font installer", () => {
  test("installs the Linux user fonts and changes the undismissed tip from installation to selection", async () => {
    const accountHome = tempDir("flywheel-font-test-");
    const sourceDir = join(accountHome, "source");
    await seedSource(sourceDir);
    const options = { platform: "linux" as const, ...account(accountHome), sourceDir };
    expect(fontTipMessage(false, options)).toBe("Tip: /font install adds the Monaspace Argon font.");
    expect(fontTipMessage(true, options)).toBeNull();

    const result = await installBundledFont({ ...options, refreshSystemCache: false }, fakeOwnedCommandRunner());

    expect(result.status.installed).toBe(true);
    expect(result.targetDir).toBe(join(accountHome, ".local", "share", "fonts", "flywheel"));
    for (const file of FONT_FILES) expect(existsSync(join(result.targetDir, file))).toBe(true);
    expect(fontTipMessage(false, options)).toBe("Tip: choose Monaspace Argon as the font in your terminal settings.");
  });

  test("reports source availability separately from installed status", async () => {
    const accountHome = tempDir("flywheel-font-test-");
    const sourceDir = join(accountHome, "source");
    await seedSource(sourceDir);

    const status = getFontStatus({ platform: "darwin", ...account(accountHome), sourceDir });

    expect(status.installed).toBe(false);
    expect(status.installable).toBe(true);
    expect(status.targetDir).toBe(join(accountHome, "Library", "Fonts"));
  });
});
