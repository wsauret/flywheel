# Releasing

Flywheel and the extension have one version and one release. `bun run release` at the repository root builds the package from the release commit, publishes it as the asset `flywheel-vscode.vsix` of the GitHub release, and then uploads those bytes to the Marketplace. There is no release of only the extension. A change to the extension ships with the next Flywheel release and appears in its release notes.

The root `package.json` states the version. `scripts/package.ts` stamps it into every package. The version in this directory's `package.json` is a placeholder that the manifest format requires, and it is never released.

## Sending it to one person, today

Build the one package and hand them the file:

```bash
cd vscode
bun run package
code --install-extension flywheel-<version>.vsix
```

The package carries no runtime, so the same file serves every machine. On a machine with no Flywheel the extension installs the current public release through the platform's bootstrap installer the first time it starts. For a **remote** machine (SSH, WSL, a dev container) install it on the remote:

```bash
code --remote ssh-remote+myhost --install-extension flywheel-<version>.vsix
```

This needs no publisher account and no marketplace. It is the right way to get it in front of a handful of people.

## How a release uploads it

The Marketplace accepts the upload only from the workflow `.github/workflows/vscode-marketplace.yml` of `wsauret/flywheel`. The Trusted Publishing policy of the publisher `flywheel-core-team` names that owner, repository, and file name, so a renamed workflow needs a changed policy. Each run gets a credential for some minutes, and no token is stored.

`bun run release` starts the workflow two times and waits for each run:

1. Before it commits anything, without a tag. The run only obtains the credential. When it cannot, the release stops and nothing is public.
2. After the release is public, with its tag. The run downloads `flywheel-vscode.vsix` from the release and checks it against `SHASUMS256.txt`. It installs the public release on a clean Linux machine and attaches with this extension. Only then does it upload the package. It ends when the Marketplace serves the version, which took about 7 minutes on 2027-01-01, and it fails after 30 minutes.

`scripts/marketplace.ts` holds these steps. A dry run and a release of a fork start no workflow. A fork's release still contains the package, which installs Flywheel from the fork.

## When the upload fails

Flywheel is public at that point and the extension is not. `bun run release` says so, exits with an error, and prints the retry:

```bash
bun run publish:extension v<version>
```

The command starts the workflow for that release and waits for it. It never uploads one version twice, so it is also safe after an upload that succeeded late. It works only while that release is the latest one. After a newer release, the newer extension is the one to upload.

Without a tag, `bun run publish:extension` runs the credential check alone.

A rollback of Flywheel does not roll back the extension, because the Marketplace has no way back to an earlier version. Publish a new release to bring both together again.

## The bootstrap check

`bun run e2e:bootstrap` installs the latest public release into a bare account home under the system temporary directory, exactly as the extension does on a new machine, starts its account service, and attaches once. It needs the network, downloads about 50 MB, and never touches the account it runs in. In a checkout whose protocol is newer than the public release, it fails at the attach.

`MINIMUM_RUNTIME_VERSION` in `src/runtime/runtime-resolver.ts` is a fixed floor, and a release does not move it. The extension compares the protocol of the running Flywheel with its own and tells the person which of the two to update.

## What a reader of the listing gets

The Marketplace page renders `README.md` and `package.json`'s `description`, `categories`, `keywords`, icon, and gallery banner. The homepage points to the Flywheel website. Privacy and support are public sections of the listing README, and the manifest sends issue reports to the public Flywheel issue tracker.

The extension identity is `flywheel-core-team.flywheel`. Changing `publisher` or `name` creates a different Marketplace extension. `package.json` names the public source repository, with `directory` set to `vscode`. `vsce` uses it to resolve relative links and images in `README.md`, so the listing shows them from the public repository.
