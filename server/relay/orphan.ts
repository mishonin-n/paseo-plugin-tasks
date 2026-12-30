// A task In Progress that nobody works on any more (PLG-110).
//
// 27.12 DST-47: the executor's run had closed hours before («Ждёт DST-45», Todo + waiting). The
// product's comment woke the old session, which took the task In Progress again outside any run of
// the relay; it and its ZeroSub continuation then stopped on their providers' limits and were closed.
// The task stood In Progress with nobody alive for 12 hours: the queue gives out only Todo, the
// handoff read «DST-47 в работе», the duty did not see it. Here the decider finds such a task; it
// goes back to Todo as a continuation (the same rule as «(продолжение)» after a return), so the
// queue carries it on in the same workspace when a provider has room.
import { continuationsOf, isAtWork } from "./continuation";
import type { LiveAgent, TaskView } from "./model";
import { isProviderLimitError, providerKey } from "./provider-limit";
import type { RelayRun } from "./state";

// The detail of an executor run the owner stopped (decide.ts): the task is the owner's, not an orphan.
export const OWNER_STOPPED = "ход остановлен владельцем";

/** A session gone this long (closed, or in error) before its task goes back: ZeroSub's continuation comes within a second. */
export const ORPHAN_GRACE_MINUTES = 10;

/**
 * A task the owner's stop keeps In Progress, all its sessions gone this long: one error line in the feed
 * for the duty (PLG-246). FVP-39 29.12: a turn cut off by the daemon read as the owner's stop, and the
 * task stood 15 hours with no line — the duty and the director saw nothing.
 */
export const OWNER_STOP_STALE_MINUTES = 30;

export interface DeadSession {
  agentId: string;
  provider: string | null;
  // In error and still listed (the duty could wake it beside the next executor): archived with the return.
  errored: boolean;
  error: string | null;
}

export interface Orphan {
  sessions: DeadSession[];
  // The newest trace of work: the status change, a comment, an agent's error.
  since: string;
  workspaceId: string | null;
  // The last comment of the gone sessions: what they did, for the next executor.
  reportCommentId: string | null;
  // Idle sessions of earlier executor runs, closed before the last one (PLG-140): not counted as alive.
  past: string[];
}

export interface OrphanInput {
  task: TaskView;
  runs: readonly RelayRun[];
  live: ReadonlyMap<string, LiveAgent>;
  now: number;
  // The provider of a preset by name (a closed agent is not listed: its thread knows the preset).
  providerOfPreset: (name: string) => string | null;
  // Who moved the task In Progress last (lastStatusChange): "" (Tasks' «· dispatched to …» line names
  // nobody), the relay, «cli» (an
  // unsigned agent, PLG-67), «agent (<id>)»; null when no record is seen.
  changeAuthor: string | null;
  // The relay's own author name (ladder.ts RELAY_AUTHOR_NAME).
  relayAuthor: string;
  // false: the owner's stop of the last executor run does not keep the task (the stale check, PLG-246).
  ownerStopHolds?: boolean;
}

/**
 * The task's sessions are all gone: closed or in error, their ZeroSub continuations too, and none
 * waits for a permission. null when one is alive (at work or idle: an idle one is upstream's —
 * nudged and then Stopped; idle sessions of earlier executor runs are not counted, PLG-140), when the task had no session, when it was moved In Progress by somebody
 * else than its own work (the owner, another agent) or stopped by the owner, or while the last trace
 * of work is fresher than ORPHAN_GRACE_MINUTES.
 */
export function orphanOf(input: OrphanInput): Orphan | null {
  const { task, runs, live, now } = input;
  if (task.status !== "in_progress") return null;
  if (runs.some((r) => !r.endedAt)) return null; // its open run decides
  const executorRuns = runs.filter((r) => r.role === "executor").sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  if (input.ownerStopHolds !== false && ownerStopped(executorRuns)) return null;
  // The relay's other roles on the task (product, director, reviewer) are not its executors: an idle
  // product that answered a question does not keep the task alive.
  const otherRoles = new Set(runs.filter((r) => r.role !== "executor" && r.agentId).map((r) => r.agentId!));
  const ids = new Set<string>();
  for (const r of executorRuns) if (r.agentId) ids.add(r.agentId);
  for (const t of task.threads) if (!otherRoles.has(t.threadId)) ids.add(t.threadId);
  if (ids.size === 0) return null;
  for (const id of [...ids]) for (const c of continuationsOf(live, id)) ids.add(c.id);
  // Sessions of earlier executor runs (PLG-140, PRO-83 29.12): their runs closed with a report or a
  // question, and a later run took the task. Idle, they stay on the card (the relay archives only
  // sessions in error), but nobody works there: the task is not theirs any more. One at work, waiting
  // for a permission or in error is read as before.
  const lastAgent = executorRuns.at(-1)?.agentId ?? null;
  const earlier = new Set(executorRuns.filter((r) => r.agentId && r.agentId !== lastAgent && r.endedAt).map((r) => r.agentId!));
  const past: string[] = [];

  const sessions: DeadSession[] = [];
  let since = task.comments.at(-1)?.createdAt ?? task.updatedAt;
  for (const id of ids) {
    const agent = live.get(id);
    if (agent && earlier.has(id) && agent.status !== "error" && !isAtWork(agent)) {
      past.push(id);
      continue;
    }
    if (agent && (agent.status !== "error" || isAtWork(agent))) return null;
    if (agent && agent.updatedAt > since) since = agent.updatedAt;
    const run = executorRuns.findLast((r) => r.agentId === id);
    const thread = task.threads.find((t) => t.threadId === id);
    const provider = agent?.provider ?? run?.provider ?? (thread?.presetName ? input.providerOfPreset(thread.presetName) : null);
    sessions.push({ agentId: id, provider: provider ? providerKey(provider) : null, errored: Boolean(agent), error: agent ? agent.lastError ?? null : null });
  }
  if (sessions.length === 0) return null;
  if (now - Date.parse(since) < ORPHAN_GRACE_MINUTES * 60_000) return null;
  // The task was taken by its own work: a dispatch, the relay, or one of its sessions. Moved In Progress
  // by the owner («You») or by another agent (a director or product marking an umbrella task like
  // DST-18 «в работе»), it is theirs: no session of its own was working on it.
  const author = input.changeAuthor;
  const ownMove =
    author === "" || author === "Tasks" || author === input.relayAuthor || author === "cli" || [...ids].some((id) => author === `agent (${id})`);
  if (!ownMove) return null;

  const threads = [...task.threads].sort((a, b) => a.attachedAt.localeCompare(b.attachedAt));
  const workspaceId = [...threads].reverse().find((t) => t.workspaceId)?.workspaceId ?? executorRuns.at(-1)?.workspaceId ?? null;
  // Their last word: a signed comment of one of them, or an unsigned one (Codex over MCP, PLG-67).
  const report = task.comments.findLast((c) => (c.kind === "agent" && c.threadId !== null && ids.has(c.threadId)) || (c.kind === "user" && c.threadId === null && c.authorName === "cli"));
  return { sessions, since, workspaceId, reportCommentId: report?.id ?? null, past };
}

/** The last executor run was stopped by the owner (decide.ts OWNER_STOPPED). */
export function ownerStopped(runs: readonly RelayRun[]): boolean {
  const last = runs.filter((r) => r.role === "executor").sort((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1);
  return last?.outcome === "canceled" && last.detail === OWNER_STOPPED;
}

/** «; старые сессии прошлых запусков простаивают и не в счёт: ca9c0d44-…, 5d97bef1-…» (PLG-140), or "". */
export function pastText(past: readonly string[]): string {
  return past.length > 0 ? `; ${past.length > 1 ? "старые сессии прошлых запусков простаивают" : "старая сессия прошлого запуска простаивает"} и не в счёт: ${past.join(", ")}` : "";
}

/** «агент 227c14aa-… (claude) закрыт; агент 54fb6087-… (codex) в ошибке — лимит провайдера: «…»». */
export function sessionsText(sessions: readonly DeadSession[]): string {
  return sessions
    .map((s) => {
      const who = `агент ${s.agentId}${s.provider ? ` (${s.provider})` : ""}`;
      if (!s.errored) return `${who} закрыт`;
      const error = (s.error ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
      return `${who} в ошибке${isProviderLimitError(s.error) ? " — лимит провайдера" : ""}${error ? `: «${error}»` : ""}`;
    })
    .join("; ");
}
