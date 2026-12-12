/**
 * Run `bun run scripts/build-agent-desktop-linux.ts` with Docker for Linux arm64
 * to refresh the Linux prebuilts. Commit both pairs and linux.json together.
 * Upstream ships GNU builds only. Each static musl pair serves both libc targets.
 */
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// vercel-labs/agent-desktop v1.4.1, unmodified, with the upstream Cargo.lock.
const revision = "e00ed7ab4b53e5dbbe2a01600783b33ca97fbd29";
const sourceSha256 = "08f228f1cb6377d2f679baf7115f277e3f8173d697b92780baaaf704918fe0d2";
const compiler = "rust:1.89.0-slim@sha256:db8618b62c62103e15e4a30c0a268d96dc5920443cfcfb7429d1f38b4225a562";
const targets = { "linux-arm64": "aarch64-unknown-linux-musl", "linux-x64": "x86_64-unknown-linux-musl" };
const binaries = ["agent-desktop", "agent-desktop-linux-clipboard-owner"];
const destination = join(import.meta.dir, "..", "third-party", "agent-desktop");

const response = await fetch(`https://codeload.github.com/vercel-labs/agent-desktop/tar.gz/${revision}`);
if (!response.ok) throw new Error(`agent-desktop source download failed: HTTP ${response.status}`);
const source = await response.bytes();
if (Bun.SHA256.hash(source, "hex") !== sourceSha256) throw new Error("agent-desktop source checksum mismatch");

// Only the output directory crosses the container boundary. Run Cargo from /
// so it does not load configuration from the extracted source directory.
const build = `
mkdir /source
tar -xz --strip-components=1 -C /source
rustup target add "$@"
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
cargo build --locked --release --manifest-path /source/Cargo.toml --target-dir /target \
  -p agent-desktop -p agent-desktop-linux --bins --target "$1" --target "$2"
for target in "$@"; do
  for file in ${binaries.join(" ")}; do
    binary="/target/$target/release/$file"
    readelf -l -d "$binary" | awk '/INTERP|NEEDED/ {print; exit 1}'
    cp "$binary" "/out/$target-$file"
  done
done
`;

interface FilePins {
  [name: string]: { sha256: string; size: number };
}

const scratch = await mkdtemp(join(tmpdir(), "flywheel-agent-desktop-"));
const manifest: { [platform: string]: FilePins } = {};
try {
  const container = Bun.spawn([
    "docker", "run", "--rm", "-i", "--platform=linux/arm64", "-v", `${scratch}:/out`, compiler,
    "bash", "-eo", "pipefail", "-c", build, "build", ...Object.values(targets),
  ], { stdin: source, stdout: "inherit", stderr: "inherit", windowsHide: true });
  if (await container.exited !== 0) throw new Error("agent-desktop Linux build failed");

  for (const [platform, target] of Object.entries(targets)) {
    const directory = join(destination, platform);
    await mkdir(directory, { recursive: true });
    const files: FilePins = {};
    for (const name of binaries) {
      const output = join(scratch, `${target}-${name}`);
      const bytes = await readFile(output);
      files[name] = { sha256: Bun.SHA256.hash(bytes, "hex"), size: bytes.byteLength };
      await copyFile(output, join(directory, name));
    }
    manifest[platform] = files;
  }
  await writeFile(join(destination, "linux.json"), `${JSON.stringify(manifest, null, 2)}\n`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
