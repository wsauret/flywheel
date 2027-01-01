/**
 * This executor's claims on processor admission (ARCH-TOOLS-051,
 * ARCH-RUNTIME-046).
 *
 * The account's governor measures and holds containers, but only the executor
 * knows which containers it owns, which chat turn started each one, and which
 * tool call each one serves. So every shell container this executor launches
 * or adopts is claimed here until its owned exit or its handover to the next
 * build, and the account's word on which of them take turns comes back here
 * (ARCH-TOOLS-092). It states two facts. That a command takes turns is stable
 * while the machine is overloaded, and it drives what a person and an agent
 * read (PI-AGENT-052). That it is held now changes with each turn, and it
 * drives the clocks: an explicit deadline does not count the time that the
 * command was held (ARCH-TOOLS-033). The account measures that time, because
 * its word can reach a stalled or detached executor long after the hold.
 */

import type { StopHold } from "../../../../../infra/process/container/stop-hold.js";
import { readMemoryStop } from "../../../../../infra/supervision/launch/command-memory-stop.js";
import type { MemoryStop, OwnedProcess } from "../../../../../infra/supervision/launch/owned-subprocess.js";

/** One claimed container as the account's governor reads it. `order` is the
 *  launch time in epoch milliseconds, so a container a later build adopts
 *  keeps its place in the queue. */
interface ProcessorClaimView {
  readonly settling?: boolean;
  readonly stopHold?: StopHold;
  readonly token: string;
  readonly pid: number;
  readonly order: number;
  readonly exempt: boolean;
}

/** The time that a claimed container was held, or that a script waited for its Worker. */
export interface HeldTime {
  /** The milliseconds of every hold from the claim, or from the script's
   *  start, until `untilMs`, by default until now, a hold in progress
   *  included. */
  heldMs(untilMs?: number): number;
  /** Settles once the hold in progress ends, or, while the account cannot say
   *  whether it holds the command, once it says so. Nothing while the work is
   *  known to run. */
  hold(): Promise<void> | undefined;
  /** Settles once the work waits no more. A command waits for processor time
   *  until its turns end, also while it runs one, and a script until it has
   *  its Worker. Nothing for work that does not wait. */
  wait(): Promise<void> | undefined;
}

/** The held time of one claimed container. */
export interface ProcessorTime extends HeldTime {
  /** How many other commands, of every project, it takes turns with. */
  others(): number;
}

/** One container that takes turns or was held, as the account states it. */
interface ProcessorTurn {
  readonly memoryStop?: MemoryStop | null;
  readonly token: string;
  /** Absent once its turns ended. */
  readonly others?: number;
  readonly held: boolean;
  /** How long it was held in all since its claim. */
  readonly heldMs: number;
}

/** What one claim states besides its container. */
interface ProcessorClaimInput {
  readonly stopHold?: StopHold;
  readonly order: number;
  /** A chat's own turn started the command, so the governor never holds it. */
  readonly exempt: boolean;
  /** The session and tool call whose status shows the hold. */
  readonly sessionId?: string;
  readonly toolUseId?: string;
}

export interface ProcessorClaims {
  /** Claims `owned` until its owned exit or its handover to the next build,
   *  and answers the container to use in its place, whose handover ends the
   *  claim. A container claimed again, when a host takes a command from the
   *  executor's keeper, keeps its place and its hold, and takes the new
   *  claim's exemption, session, and tool call. */
  claim(owned: OwnedProcess, claim: ProcessorClaimInput): OwnedProcess;
  /** The held time of the container whose ownership token is `token`. A
   *  container this executor does not claim is never held. */
  heldTime(token: string): ProcessorTime;
  /** Every claimed container, oldest first. */
  claims(): readonly ProcessorClaimView[];
  /** Told each time the claimed set or an exemption changes. The account
   *  also answers final stop decisions. Unsubscribe it only on permanent
   *  close, not when its transport detaches. */
  onClaimsChanged(listener: () => void, role?: "account"): () => void;
  /** Takes the account's complete set of this executor's containers that take
   *  turns or were held. A token this executor no longer claims is ignored. */
  applyTurns(turns: readonly ProcessorTurn[]): void;
  /** The account cannot be heard, so it can hold a command, or have continued
   *  it, unknown to this executor. Until the next `applyTurns`, the deadline
   *  of a command that it may hold does not expire. */
  accountDetached(): void;
  /** The tool calls of the session's commands that take turns, oldest first,
   *  whether each one is held now or not. */
  heldToolCallIds(sessionId: string): readonly string[];
  /** Told the session when one of its commands begins or ends its turns. */
  onHoldsChanged(listener: (sessionId: string) => void): () => void;
}

interface Claim extends ProcessorClaimInput, ProcessorTime {
  settling?: PromiseWithResolvers<MemoryStop | null>;
  readonly token: string;
  readonly pid: number;
  /** Set while the container takes turns. */
  turns: { others: number; readonly ended: PromiseWithResolvers<void> } | undefined;
  /** Set while the account holds the container. */
  released: PromiseWithResolvers<void> | undefined;
  /** Each change between held and running, oldest first, with the held time up
   *  to it, so that a reading need not add up a long command's every turn. */
  readonly changes: { readonly atMs: number; readonly held: boolean; heldMs: number }[];
  exempt: boolean;
  sessionId?: string;
  toolUseId?: string;
}

/** The hold time of a container that processor admission never holds. */
export const NEVER_HELD: ProcessorTime = { heldMs: () => 0, hold: () => undefined, wait: () => undefined, others: () => 0 };

function createProcessorClaims(): ProcessorClaims {
  const claims = new Map<string, Claim>();
  // Each status reads one session's commands that take turns, so they are
  // indexed by session rather than found by a scan over every claim.
  const turnsBySession = new Map<string, Set<Claim>>();
  const indexTurns = (claim: Claim, takesTurns: boolean): void => {
    if (claim.sessionId === undefined) return;
    const session = turnsBySession.get(claim.sessionId) ?? new Set<Claim>();
    if (takesTurns) session.add(claim);
    else session.delete(claim);
    if (session.size === 0) turnsBySession.delete(claim.sessionId);
    else turnsBySession.set(claim.sessionId, session);
  };
  let report: (() => void) | undefined;
  const claimListeners = new Set<() => void>();
  const holdListeners = new Set<(sessionId: string) => void>();
  const claimsChanged = (): void => { for (const listener of claimListeners) listener(); };
  const holdsChanged = (sessionIds: Iterable<string | undefined>): void => {
    for (const sessionId of new Set(sessionIds)) {
      if (sessionId === undefined) continue;
      for (const listener of holdListeners) listener(sessionId);
    }
  };
  /** Settles once the account can be heard again. */
  let detached: PromiseWithResolvers<void> | undefined;
  /** Takes whether the claim is held now, and for how long it was held. */
  const setHeld = (claim: Claim, held: boolean, heldMs: number): void => {
    const atMs = Date.now();
    const last = claim.changes.at(-1);
    if (last?.held === held) last.heldMs += heldMs - claim.heldMs(atMs);
    else claim.changes.push({ atMs, held, heldMs });
    if (held) claim.released ??= Promise.withResolvers();
    else {
      claim.released?.resolve();
      claim.released = undefined;
    }
  };
  /** Answers whether the claim took turns. */
  const endTurns = (claim: Claim): boolean => {
    const { turns } = claim;
    if (turns === undefined) return false;
    indexTurns(claim, false);
    claim.turns = undefined;
    turns.ended.resolve();
    return true;
  };
  const unclaim = (token: string): void => {
    const claim = claims.get(token);
    if (claim === undefined) return;
    claims.delete(token);
    if (claim.released !== undefined) setHeld(claim, false, claim.heldMs());
    const tookTurns = endTurns(claim);
    claimsChanged();
    if (tookTurns) holdsChanged([claim.sessionId]);
  };
  const assign = (claim: Claim, input: ProcessorClaimInput): void => {
    claim.exempt = input.exempt;
    if (input.sessionId === undefined) delete claim.sessionId;
    else claim.sessionId = input.sessionId;
    if (input.toolUseId === undefined) delete claim.toolUseId;
    else claim.toolUseId = input.toolUseId;
  };
  return {
    claim(owned, input) {
      const existing = claims.get(owned.token);
      if (existing) {
        const sessionBefore = existing.sessionId;
        const takesTurns = existing.turns !== undefined;
        if (takesTurns) indexTurns(existing, false);
        assign(existing, input);
        if (takesTurns) indexTurns(existing, true);
        claimsChanged();
        if (takesTurns) holdsChanged([sessionBefore, existing.sessionId]);
      } else {
        const claim: Claim = {
          token: owned.token,
          pid: owned.pid,
          order: input.order,
          ...(input.stopHold ? { stopHold: input.stopHold } : {}),
          exempt: input.exempt,
          turns: undefined,
          released: undefined,
          changes: [],
          heldMs: (untilMs = Date.now()) => {
            const last = claim.changes.findLast((change) => change.atMs <= untilMs);
            if (last === undefined) return 0;
            return last.heldMs + (last.held ? untilMs - last.atMs : 0);
          },
          // The governor never holds an exempt container, so nothing about
          // one is unknown while the account cannot be heard.
          hold: () => claim.released?.promise ?? (claim.exempt ? undefined : detached?.promise),
          wait: () => claim.turns?.ended.promise,
          others: () => claim.turns?.others ?? 0,
        };
        assign(claim, input);
        claims.set(owned.token, claim);
        claimsChanged();
      }
      const release = (): void => { unclaim(owned.token); };
      const exited = owned.exited.then(async (exit) => {
        try {
          // A group kill reports SIGKILL, a terminated job exits with 1, and
          // an adopted supervisor can only report a closed channel.
          if (exit.memoryStop || (exit.statusOf === "payload" && exit.signal !== "SIGKILL" && !(process.platform === "win32" && exit.code === 1))) return exit;
          const memoryStop = readMemoryStop(owned.token);
          if (memoryStop) return { ...exit, memoryStop };
          const claim = claims.get(owned.token);
          if (!report || !claim) return exit;
          // The kernel can deliver the exit before the account can send a
          // decision. Ask after exit, before dropping this token. An earlier
          // report of turns cannot answer this question.
          claim.settling ??= Promise.withResolvers<MemoryStop | null>();
          report();
          const decision = await claim.settling.promise;
          return decision ? { ...exit, memoryStop: decision } : exit;
        } finally {
          release();
        }
      }, (error: unknown) => { release(); throw error; });
      const handOver = owned.handOver;
      const claimed: OwnedProcess = {
        ...owned,
        exited,
        async terminate(end) {
          await owned.terminate(end);
          return exited;
        },
      };
      if (handOver === undefined) return claimed;
      return {
        ...claimed,
        handOver: async (request) => {
          const answer = await handOver(request);
          // The next build claims the command again when it adopts it.
          if (answer.kind === "handed_over") release();
          return answer.kind === "exited" ? { kind: "exited", exit: await exited } : answer;
        },
      };
    },
    heldTime: (token) => claims.get(token) ?? NEVER_HELD,
    claims: () => [...claims.values()]
      .sort((a, b) => a.order - b.order)
      .map(({ token, pid, order, exempt, stopHold, settling }) => ({ token, pid, order, exempt, ...(stopHold ? { stopHold } : {}), ...(settling ? { settling: true } : {}) })),
    onClaimsChanged(listener, role) {
      claimListeners.add(listener);
      if (role === "account") report = listener;
      return () => {
        claimListeners.delete(listener);
        if (report !== listener) return;
        report = undefined;
        for (const claim of claims.values()) claim.settling?.resolve(null);
      };
    },
    applyTurns(turns) {
      const byToken = new Map(turns.map((turn) => [turn.token, turn]));
      const changed: (string | undefined)[] = [];
      for (const claim of claims.values()) {
        const next = byToken.get(claim.token);
        if (claim.settling) {
          if (next?.memoryStop !== undefined) claim.settling.resolve(next.memoryStop);
          continue;
        }
        setHeld(claim, next?.held ?? false, next?.heldMs ?? 0);
        if (next?.others === undefined) {
          if (endTurns(claim)) changed.push(claim.sessionId);
          continue;
        }
        if (claim.turns === undefined) {
          claim.turns = { others: next.others, ended: Promise.withResolvers() };
          indexTurns(claim, true);
          changed.push(claim.sessionId);
        }
        // No status shows the count or the hold of one turn, so nothing is
        // told when only these change.
        claim.turns.others = next.others;
      }
      detached?.resolve();
      detached = undefined;
      holdsChanged(changed);
    },
    accountDetached() { detached ??= Promise.withResolvers(); },
    heldToolCallIds: (sessionId) => [...turnsBySession.get(sessionId) ?? []]
      .sort((a, b) => a.order - b.order)
      .flatMap((claim) => claim.toolUseId ?? []),
    onHoldsChanged(listener) {
      holdListeners.add(listener);
      return () => { holdListeners.delete(listener); };
    },
  };
}

let shared: ProcessorClaims | undefined;

/** One project executor hosts one project runtime per process, so every shell
 *  owner of the process claims through this one registry, which its
 *  lifecycle channel reports to the account. */
export function sharedProcessorClaims(): ProcessorClaims {
  shared ??= createProcessorClaims();
  return shared;
}

/** How long the work that started at `startedAtMs` has run until `untilMs`,
 *  without the time that it was held (PI-AGENT-052). */
export function ranMs(startedAtMs: number, held: Pick<HeldTime, "heldMs">, untilMs: number = Date.now()): number {
  return Math.max(0, untilMs - startedAtMs - held.heldMs(untilMs));
}

/** Calls `expire` once the time `held` was not held reaches `deadlineAtMs`:
 *  the deadline moves later by every hold, at the release of that hold
 *  (ARCH-TOOLS-033). A deadline that is past already expires at once. When its
 *  timer runs late, the event loop stalled, and the timer can run before the
 *  messages that arrived meanwhile, one of which can state a hold. So the
 *  deadline then expires one turn of the loop later. Answers the cancel. */
export function armUnheldDeadline(deadlineAtMs: number, held: Pick<HeldTime, "heldMs" | "hold">, expire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const arm = (messagesRead: boolean): void => {
    timer = undefined;
    if (cancelled) return;
    const hold = held.hold();
    if (hold !== undefined) {
      void hold.then(() => { arm(false); });
      return;
    }
    const remainingMs = deadlineAtMs + held.heldMs() - Date.now();
    if (remainingMs === 0 || (remainingMs < 0 && messagesRead)) expire();
    else timer = setTimeout(arm, Math.max(0, remainingMs), remainingMs < 0);
  };
  arm(true);
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
