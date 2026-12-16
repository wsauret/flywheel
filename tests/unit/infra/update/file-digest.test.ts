import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sha256File } from "../../../../src/infra/update/file-digest.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-file-digest-"));

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe("file digest", () => {
  test("a multi-chunk payload matches its known SHA-256", async () => {
    const bytes = Buffer.alloc(3 * 1024 * 1024);
    for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251;
    const file = path.join(TMP, "large.bin");
    fs.writeFileSync(file, bytes);
    expect(await sha256File(file)).toBe("a1feacf0d812ba4d0b0e463ed45bbd583cea1de55c54693116754b30b5794745");
  });

  test("an absent file fails instead of digesting nothing", async () => {
    await expect(sha256File(path.join(TMP, "absent"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
