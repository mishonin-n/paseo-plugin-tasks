// The silence nudge reaches only an agent the relay runs (PLG-112, design/README.md §19j).
//
// Upstream's sweep (`sweepStoppedTasks`, server/domain.ts) sends «Tasks: this task has had no
// activity for 10 minutes…» once to every live thread of a quiet In Progress card. The card keeps
// the sessions of the relay's closed runs: the executor that stopped with «Ждёт», the one of the round
// before «вернуть». They are idle, not archived (the relay archives reviewers, handoffs and sessions in
// error only, §19h), so the nudge woke them beside the executor of the open run — work outside the
// relay, as DST-47 (§19i), by another path.
//
// Archiving them is no fix: upstream takes every entry of `paseo.agents.list()` as live, archived too.
// So the relay wraps two store reads of the sweep (server/domain.ts is not edited, FORK.md):
// - `listStoppableTasks`: a card's threads that are sessions of closed runs of a live chain are left
//   out when another thread is left (the agent of the open run, an agent started by hand). The sweep
//   then reads quiet, nudges and puts in Stopped by those only — the agent the relay counts as at work.
// - an epic In Progress and a task with ask-lead are quiet (PLG-158): left out of the sweep altogether.
// - nobody else on the card: its threads stay (Stopped as upstream), and `getTaskNudgedAt` — asked
//   right before the nudge only — writes upstream's «no agent could be nudged» itself and answers with
//   the time: nobody is nudged, the task goes to Stopped (Needs you), as when a session cannot be nudged.
import { type TasksApiStore } from "../domain";
import { closedAt, closedRunOf, ROLE } from "./comment-route";
import { labelName, readRelayConfig, type RelayConfig } from "./config";
import { chainTimeZone } from "./time";
import type { RelayRun, RelayState } from "./state";

export interface NudgePlan {
  // Threads of the card the nudge may reach.
  allowed: string[];
  // Sessions of closed runs of the relay on live chains: never nudged.
  excluded: { agentId: string; closed: RelayRun }[];
}

/**
 * Pure: who the silence nudge of a card may reach. null — no session of a closed run of a live chain
 * on the card: upstream as is. A closed run of a dry-run chain is upstream's too (the relay only writes
 * what it would do); an agent at work in an open run (any task) or never run by the relay is allowed.
 */
export function planNudge(threadIds: readonly string[], runsOf: (agentId: string) => readonly RelayRun[], liveChainIds: ReadonlySet<string>): NudgePlan | null {
  const allowed: string[] = [];
  const excluded: NudgePlan["excluded"] = [];
  for (const id of new Set(threadIds)) {
    const closed = closedRunOf(id, runsOf(id));
    if (closed && liveChainIds.has(closed.chainId)) excluded.push({ agentId: id, closed });
    else allowed.push(id);
  }
  return excluded.length > 0 ? { allowed, excluded } : null;
}

export interface NudgeGuardDeps {
  store: TasksApiStore;
  state: RelayState;
  log: (message: string) => void;
}

type Tasks = TasksApiStore["tasks"];

/** Wraps `store.tasks.listStoppableTasks` and `getTaskNudgedAt`; returns the unwrap. Off without a live, enabled chain in relay.json. */
export function guardSilenceNudge(deps: NudgeGuardDeps): () => void {
  const tasks = deps.store.tasks as { listStoppableTasks: Tasks["listStoppableTasks"]; getTaskNudgedAt: Tasks["getTaskNudgedAt"] };
  const originalList = tasks.listStoppableTasks;
  const originalNudgedAt = tasks.getTaskNudgedAt;
  // Cards of the last sweep whose every thread is a session of a closed run.
  let onlyClosed = new Map<string, { plan: NudgePlan; config: RelayConfig }>();

  const list = function guardedListStoppableTasks(this: unknown): ReturnType<Tasks["listStoppableTasks"]> {
    const candidates = originalList.call(this ?? deps.store.tasks);
    onlyClosed = new Map();
    try {
      const config = liveConfig(deps);
      if (!config) return candidates;
      const liveChains = new Set(config.chains.filter((c) => c.enabled && c.mode === "live").map((c) => c.id));
      // Quiet cards (PLG-158, §16.1): an epic In Progress (its lead's session idles between events) and a
      // task that waits for its lead (ask-lead) are not nudged and not Stopped; one Stopped before is not any more.
      const quietLabels = new Set([labelName(config, "epic"), labelName(config, "ask-lead")]);
      const quiet = (taskId: string) => deps.store.tasks.listLabelsForTask(taskId).some((l) => quietLabels.has(l.name));
      return candidates.filter((task) => {
        if (!quiet(task.taskId)) return true;
        if (task.stoppedSince !== null) deps.store.tasks.setTaskStoppedSince(task.taskId, null);
        return false;
      }).map((task) => {
        const plan = planNudge(task.threads.map((t) => t.threadId), (id) => deps.state.listRunsOfAgent(id), liveChains);
        if (!plan) return task;
        if (plan.allowed.length === 0) {
          onlyClosed.set(task.taskId, { plan, config });
          return task;
        }
        const allowed = new Set(plan.allowed);
        return { ...task, threads: task.threads.filter((t) => allowed.has(t.threadId)) };
      });
    } catch (error) {
      console.warn("Tasks relay: silence nudge:", error);
      return candidates;
    }
  };

  const nudgedAt = function guardedGetTaskNudgedAt(this: unknown, taskId: string): string | null {
    const at = originalNudgedAt.call(this ?? deps.store.tasks, taskId);
    const held = onlyClosed.get(taskId);
    if (at || !held) return at;
    onlyClosed.delete(taskId);
    try {
      return holdNudge(deps, taskId, held.plan, held.config);
    } catch (error) {
      console.warn(`Tasks relay: silence nudge of ${taskId}:`, error);
      return at;
    }
  };

  tasks.listStoppableTasks = list;
  tasks.getTaskNudgedAt = nudgedAt;
  return () => {
    if (tasks.listStoppableTasks === list) tasks.listStoppableTasks = originalList;
    if (tasks.getTaskNudgedAt === nudgedAt) tasks.getTaskNudgedAt = originalNudgedAt;
  };
}

function liveConfig(deps: NudgeGuardDeps): RelayConfig | null {
  const loaded = readRelayConfig(deps.store.dataDir);
  if (loaded.status !== "ok") return null;
  return loaded.config.chains.some((c) => c.enabled && c.mode === "live") ? loaded.config : null;
}

// As upstream's nudgeAgents when no session can be nudged: the time and the system comment, no message.
function holdNudge(deps: NudgeGuardDeps, taskId: string, plan: NudgePlan, config: RelayConfig): string {
  const now = new Date().toISOString();
  deps.store.tasks.setTaskNudgedAt(taskId, now);
  deps.store.tasks.createComment({ taskId, kind: "system", authorName: "Tasks", body: "No activity for 10 minutes, and no agent could be nudged." });
  const chainId = plan.excluded[0]!.closed.chainId;
  const tz = chainTimeZone(config.chains.find((c) => c.id === chainId));
  const taskKey = deps.store.tasks.getTask(taskId)?.key ?? taskId;
  const sessions = plan.excluded.map((e) => `${e.agentId} (${ROLE[e.closed.role] ?? e.closed.role}, закрыт в ${closedAt(e.closed.endedAt!, tz)})`).join(", ");
  const text = `${taskKey}: толчок Tasks при тишине не отправлен — на карточке только сессии закрытых запусков эстафеты: ${sessions}. Задача уходит в Stopped.`;
  deps.state.addEvent({ chainId, taskId, taskKey, type: "note", text });
  deps.log(`[${chainId}] ${text}`);
  return now;
}
