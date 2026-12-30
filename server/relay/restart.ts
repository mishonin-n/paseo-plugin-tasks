// Runs closed with the daemon (PLG-140).
//
// The daemon lives inside the Paseo desktop app (`desktopManaged`): when the app starts again, every
// agent at work is closed. 28–29.12 that happened three times and closed six executors. The relay
// read each as «сессия закрыта без отчёта»: the run closed silent, the task stood In Progress until
// the PLG-110 rule (orphan.ts) took it back 11–29 minutes later — or never, when old idle sessions of
// earlier runs stood on the card (PRO-83) — and the killed run counted against runsPerTaskPerDay
// (FVP-14 waited 3 h 47 min with «запусков исполнителя сегодня 3 из 3»).
//
// The relay lives in the daemon too: it starts again with it. A run opened before this start whose
// agent is already gone on the relay's first pass after it was closed with the daemon. The relay also
// starts again when only the plugin reloads (`paseo plugin update`), and agents work on through it: an
// agent still alive on that first pass and gone later closed while the relay ran — the old «закрыта
// без отчёта», counted against the day (PLG-140 review). It is no work of the task:
// the task goes back to the queue as a continuation in the same pass, and the run does not count
// against the task's runs of the day (decide.ts wasNoWork).
import type { LiveAgent } from "./model";
import type { RelayRun } from "./state";

/** The detail of a run closed with the daemon: wasNoWork and the feed read it. */
export const CLOSED_WITH_DAEMON = "сессия закрыта перезапуском демона";

/** The relay's start in this daemon, as the decider sees it (ChainSnapshot). */
export interface RelayStart {
  // When the relay started.
  relayStartedAt?: string | null;
  // The agents of open runs alive on the relay's first pass after its start; null: no pass yet.
  aliveAtRelayStart?: ReadonlySet<string> | null;
}

/**
 * The run's agent is gone (closed or not listed, no continuation found by the caller), the run was
 * opened before the relay started in this daemon, and its agent was already gone on the first pass
 * after that start: the agent was at work when the daemon stopped. An agent alive on that pass closed
 * later, while the relay ran. Without the start time or the first pass (tests of older snapshots)
 * nothing is read as such.
 */
export function closedWithDaemon(run: Pick<RelayRun, "startedAt" | "endedAt" | "agentId">, agent: LiveAgent | undefined, start: RelayStart): boolean {
  const { relayStartedAt, aliveAtRelayStart } = start;
  if (agent || run.endedAt || !relayStartedAt || !aliveAtRelayStart) return false;
  if (run.agentId && aliveAtRelayStart.has(run.agentId)) return false;
  return run.startedAt < relayStartedAt;
}

export function isClosedWithDaemon(run: Pick<RelayRun, "detail">): boolean {
  return run.detail === CLOSED_WITH_DAEMON;
}

// The agent's process did not start or its launcher went away (PLG-246). 29.12 22:58 the PC was
// restarted: the Paseo app stopped the daemon, the process launcher went first, and FVP-39's turn
// failed «Failed to spawn Claude Code process: Process launcher helper IPC disconnected unexpectedly».
// No work of the task failed: the session was cut off, like with the daemon (CLOSED_WITH_DAEMON).

/** The detail of a run whose agent process did not start (spawn error): wasNoWork and the feed read it. */
export const SPAWN_FAILED = "процесс агента не запустился";

/** Spawn failures of one task a day read as no work; more go the way of any failure (retry, two failures). */
export const SPAWN_FAILURES_PER_DAY = 2;

const SPAWN_ERROR = /failed to spawn .*process|process launcher helper|launcher helper ipc disconnected/i;

/** The turn's error says the agent's process did not start (not the task's failure). */
export function isSpawnError(error: string | null | undefined): boolean {
  return Boolean(error && SPAWN_ERROR.test(error));
}

export function isSpawnFailed(run: Pick<RelayRun, "detail">): boolean {
  return (run.detail ?? "").startsWith(SPAWN_FAILED);
}

/** Cut off from outside (the daemon, the process launcher): no work of the task, no report, not counted. */
export function isCutOff(run: Pick<RelayRun, "detail">): boolean {
  return isClosedWithDaemon(run) || isSpawnFailed(run);
}
