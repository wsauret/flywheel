import { importComposing } from "./composition/module-registries.js"
import type { StartupDirectories } from "../infra/platform/files/directory-authorities.js"
import { Log } from "../infra/diagnostics/log.js"

/** What every run mode that composes a runtime does before it composes one:
 *  seed config defaults and optionally publish bundled references.
 *
 *  It runs before any policy or config read, so the TUI, the editor server, and
 *  a headless run all see the same canonical state rather than each racing the
 *  preparation from its own start. Utility subcommands do not run it: they read
 *  what is already there and have no runtime to prepare for.
 *
 *  Every step here is non-fatal. A project that cannot be prepared still opens;
 *  it opens with a warning rather than refusing to start over state the user
 *  cannot reach to repair. */
export async function prepareProjectDefaults(directories: StartupDirectories, options: { readonly publishReferences: boolean }): Promise<void> {
  const { seedConfigDefaults } = await importComposing(() => import("../orchestration/config/writer.js"))
  const seeded = seedConfigDefaults({ userDataRoot: directories.userDataRoot })
  if (!seeded.ok) Log.Default.warn("config default seeding failed", { error: seeded.error.message })
  if (options.publishReferences) {
    const [{ publishBundledReferences }, { loadBundledDefaultCatalog }, { shippedDefinitionBundles }] = await Promise.all([
      import("../workflows/definitions/installer.js"),
      import("../workflows/definitions/bundled-defaults.js"),
      importComposing(() => import("../orchestration/module-contract/module-catalog.js")),
    ])
    await publishBundledReferences(directories.userDataRoot, loadBundledDefaultCatalog(shippedDefinitionBundles()))
  }
}
