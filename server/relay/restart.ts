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
// agent is gone by the first look after it was closed with the daemon. It is no work of the task:
// the task goes back to the queue as a continuation in the same pass, and the run does not count
// against the task's runs of the day (decide.ts wasNoWork).
import type { LiveAgent } from "./model";
import type { RelayRun } from "./state";

/** The detail of a run closed with the daemon: wasNoWork and the feed read it. */
export const CLOSED_WITH_DAEMON = "сессия закрыта перезапуском демона";

/**
 * The run's agent is gone (closed or not listed, no continuation found by the caller) and the run
 * was opened before the relay started in this daemon: the agent was at work when the daemon stopped.
 * Without the start time (tests of older snapshots) nothing is read as such.
 */
export function closedWithDaemon(run: Pick<RelayRun, "startedAt" | "endedAt">, agent: LiveAgent | undefined, relayStartedAt: string | null | undefined): boolean {
  if (agent || run.endedAt || !relayStartedAt) return false;
  return run.startedAt < relayStartedAt;
}

export function isClosedWithDaemon(run: Pick<RelayRun, "detail">): boolean {
  return run.detail === CLOSED_WITH_DAEMON;
}
