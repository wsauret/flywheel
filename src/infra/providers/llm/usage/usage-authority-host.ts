import { existsSync } from "node:fs";
import { embeddedEntrySpecifier, runsThroughBun } from "../../../platform/cli-subprocess.js";
import { createBoundedWorkerSpawner } from "../../../process/workers/bounded-worker-spawner.js";
import { hostedOnWorker, openedHere, type HostedMethods } from "../../../process/workers/worker-methods.js";
import { createUsageAuthority, type UsageAuthority } from "./usage-authority.js";

interface UsageAuthorityProfile { readonly id: string; readonly directory: string }

/** What the file states of itself: its profile, the incarnation of its ledger, when that ledger began, and how many changes it has committed. */
export interface UsageAuthorityMetadata { readonly profileId: string; readonly incarnation: string; readonly trackingStart: string; readonly revision: number }

/** The usage authority as methods that run on any thread: each argument and each result can cross to a Worker. */
export interface ServedUsageAuthority extends Omit<UsageAuthority, "dbFile" | "profileId" | "trackingStart" | "revision" | "incarnation" | "accountKey" | "acquireFetch" | "fetch" | "dispose"> {
  metadata(): UsageAuthorityMetadata;
  close(): void;
}

export type HostedUsageAuthority = HostedMethods<ServedUsageAuthority>;

/** Hosts the usage authority of one profile. The first call opens its file. While the file does not open, each call
 *  rejects with the reason and the next call opens it again (ARCH-PROVIDERS-097). */
export type UsageAuthorityHost = (profile: UsageAuthorityProfile) => HostedUsageAuthority;

export function servedUsageAuthority(authority: UsageAuthority): ServedUsageAuthority {
  return {
    ...authority,
    metadata: () => ({ profileId: authority.profileId, incarnation: authority.incarnation(), trackingStart: authority.trackingStart, revision: authority.revision() }),
    close: authority.dispose,
  };
}

/** Opens the usage authority of a profile. Throws when the profile has no directory, which it does not create.
 *  `lockWaitMs` is that of `UsageAuthorityOptions`. */
export function openServedUsageAuthority({ id, directory, lockWaitMs }: UsageAuthorityProfile & { readonly lockWaitMs?: number }): ServedUsageAuthority {
  if (!existsSync(directory)) throw new Error(`profile ${id} has no directory`);
  return servedUsageAuthority(createUsageAuthority({ profileDir: directory, profileId: id, lockWaitMs }));
}

/** On the thread that calls it, for a process whose event loop no person waits on. */
export function usageAuthorityHere(profile: UsageAuthorityProfile): HostedUsageAuthority {
  return openedHere(() => openServedUsageAuthority(profile));
}

/** How long the Worker waits for another process's lock. Every open project has an executor that writes this file, and a
 *  refused append fails the turn that waits for it, so the Worker waits longer than an event loop can. */
const WORKER_LOCK_WAIT_MS = 5_000;

/** On a Worker of its own, so that no read, lock, or sync of the file holds an event loop that a person waits on
 *  (ARCH-RUNTIME-011). */
export function usageAuthorityOnWorker(profile: UsageAuthorityProfile): HostedUsageAuthority {
  return hostedOnWorker({
    name: "usage-authority",
    specifier: runsThroughBun(process.execPath)
      ? new URL("usage-authority-worker.ts", import.meta.url).href
      : embeddedEntrySpecifier(import.meta.dir, "usage-authority-worker.js"),
    init: { ...profile, lockWaitMs: WORKER_LOCK_WAIT_MS },
    spawn: createBoundedWorkerSpawner("usage-authority"),
  });
}
