// Pure decider (design/README.md §7, §13, §14, §20). Every reconcile starts
// from facts; events only wake it up. Nothing here talks to Paseo or SQLite.
import { STATUS_LABELS, TASK_PRIORITIES, type TaskStatus } from "../../shared/constants";
import { costlyReason } from "./review-cost";
import { choosePreset, type PresetRequest } from "./choose";
import { disabledProviders, labelName, projectLimit, type LabelKey } from "./config";
import { agentLabel, continuationOf, continuationsOf, failedTurnSettlesAt, isAtWork, keptForContinuation, roleWho, turnOf, waitsForContinuation } from "./continuation";
import { orphanOf, OWNER_STOP_STALE_MINUTES, OWNER_STOPPED, ownerStopped, pastText, sessionsText } from "./orphan";
import { CLOSED_WITH_DAEMON, closedWithDaemon, isCutOff, isSpawnError, isSpawnFailed, SPAWN_FAILED, SPAWN_FAILURES_PER_DAY } from "./restart";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "./model";
import { approveRunOf, chatIncoming, EPIC_ACCEPTANCE_LINE, isOwnerComment, isQuestionComment, ladderAnswers, ladderHandoffs, LEAD_APPROVED_LINE, LEAD_REMARKS_LINE, LEAD_STEP, leadQuestion, leadRunOf, ownerAnswers, ownerZoneHold, planDecision, openQuestion, productRunOf, questionKeptBy, questionRemoved, questionSince, questionText, RELAY_AUTHOR_NAME, upperAnswers, URGENT_LINE, urgentRunOf, type LeadPhase, type OpenQuestion, type OwnerZoneHold, type UrgentStage } from "./ladder";
import { disputeDecision, handoffRunOf, isOwnerYes, toDirector, urgentToDirector, parseBacklogPicks, parseFirstChoice, parseSuggestion, parseVerdict, REPORT_REQUEST, VERDICT_REQUEST, askLeadHoldText, leadAnswerText, ASK_LEAD_NO_EPIC } from "./prompts";
import { allClosedAt, epicInbox, leadAsk, wakes, type LeadItem } from "./epic-run";
import type { EventType, RelayRun, ResumeRow, RunOutcome, RunRole } from "./state";

export { nextReviewPreset, pickReviewPreset } from "./choose";
export { isOwnerComment, ownerAnswers } from "./ladder";
import { DISABLED_WHY, isLimitRefusal, providerKey, providerLimits, roomNames, withDisabledProviders, PROVIDER_LIMIT_MINUTES } from "./provider-limit";
import { chainTimeZone, clock, dayKey, inWorkHours, nextDayStart } from "./time";
import { formatWaitTime, waitedLine } from "../fork/wait-until";

const WORKING = new Set(["running", "initializing"]);
// Urgent that no launch could take this long (pause, launches, agents): an error in the feed for the
// duty engineer, who starts the director's pass out of schedule, and a line in the director's inbox (PLG-57).
const URGENT_STUCK_MS = 5 * 60_000;
// A question from below starts with «Вопрос:» (owner-zones).
const MINUTE = 60_000;
// Run details of an executor that stopped to wait (PLG-111): for another task (Todo + waiting) — carried
// on as a continuation once unblocked; for people (On Hold without a question).
export const WAITS_FOR_TASK = "ждёт другую задачу";
export const WAITS_FOR_PEOPLE = "ждёт людей (On Hold)";
// … or until a time (PLG-35, relay_waits): carried on the same way once the time comes.
export const WAITS_FOR_TIME = "ждёт срока";
// … or for its lead's answer longer than askLeadHoldMinutes (PLG-158): carried on when the answer comes.
export const WAITS_FOR_LEAD = "ждёт ответа ведущего";
// The lead's answer reaches the executor by --notify; no turn of the executor this long after it → the relay hands it over.
const LEAD_ANSWER_GRACE_MS = 2 * MINUTE;
// A comment with --notify to an executor at work interrupts its turn (`canceled`) and starts the next one
// at once (PLG-227). The pass after the turn's end comes a debounce later (3 s) and sees the agent at work;
// a pass that lands between the two, the canceled turn fresher than this, waits for the next one.
const CANCEL_SETTLE_MS = 2_000;
// A lead's «Вопрос:» and its label may land a little after the relay saw the turn end (PLG-85).
const LEAD_QUESTION_SLACK = 5 * MINUTE;
// An epic In Progress with no open sub-task and no lead this long stands still (PLG-154).
const EPIC_IDLE_MS = 30 * MINUTE;

export interface QueueItem {
  task: TaskView;
  kind: "executor" | "reviewer";
  group: 1 | 2 | 3 | 4;
  resume: ResumeRow | null;
}

const STATUS_BY_LABEL = new Map<string, TaskStatus>(
  (Object.entries(STATUS_LABELS) as [TaskStatus, string][]).map(([status, label]) => [label, status]),
);

// "Status changed to In Review by agent (id)" → { status, author, at }
export function lastStatusChange(task: TaskView, status?: TaskStatus): { status: TaskStatus; author: string; at: string } | null {
  for (let i = task.comments.length - 1; i >= 0; i -= 1) {
    const comment = task.comments[i]!;
    if (comment.kind !== "system") continue;
    const match = /^Status changed to (.+?)(?: by (.+?))?(?: · .*)?$/.exec(comment.body.split("\n")[0]!);
    if (!match) continue;
    const changed = STATUS_BY_LABEL.get(match[1]!.trim());
    if (!changed) continue;
    if (status && changed !== status) continue;
    return { status: changed, author: match[2] ?? "", at: comment.createdAt };
  }
  return null;
}

// Every status change of the task, oldest first (the system comments).
function statusChanges(task: TaskView): { status: TaskStatus; author: string; at: string }[] {
  const out: { status: TaskStatus; author: string; at: string }[] = [];
  for (const comment of task.comments) {
    if (comment.kind !== "system") continue;
    const one = lastStatusChange({ ...task, comments: [comment] });
    if (one) out.push(one);
  }
  return out;
}

export function inReviewSince(task: TaskView): string {
  return lastStatusChange(task, "in_review")?.at ?? task.createdAt;
}

// A comment written without the agent's id: the CLI/MCP marks it `kind: "user"`, author "cli".
// Codex starts the `tasks` MCP server with a cleaned environment (no PASEO_AGENT_ID), so a Codex
// agent's MCP `tasks_comment` lands here unless it passes threadId itself (PLG-67). The Telegram
// bridge's owner replies are also "cli" and are never the agent's.
function isUnsignedComment(c: CommentView): boolean {
  return c.kind === "user" && c.threadId === null && c.authorName === "cli" && !isOwnerComment(c);
}

// The run agent's comments in the task since the run started: its own, and unsigned ones written
// during the run (nobody else writes to the task while its agent is at work).
function ownComments(task: TaskView | null | undefined, run: RelayRun): CommentView[] {
  if (!task || !run.agentId) return [];
  return task.comments.filter(
    (c) => c.createdAt >= run.startedAt && ((c.kind === "agent" && c.threadId === run.agentId) || isUnsignedComment(c)),
  );
}

// One turn of a role the relay keeps one of at a time (PLG-136): the handoff of the chain, the product
// of a project on its questions, the lead on its epic, the product or the director on an urgent task.
function turnKey(run: Pick<RelayRun, "role" | "reason" | "taskId">): string {
  const urgent = urgentRunOf(run);
  if (urgent) return `urgent:${urgent.taskId}:${urgent.stage}`;
  const approve = approveRunOf(run);
  if (approve) return `approve:${approve.taskId}:${approve.caseKey}`;
  const lead = leadRunOf(run);
  if (lead) return `lead:${lead.taskId}`;
  if (run.role === "product") return `product:${productRunOf(run)?.prefix ?? ""}`;
  if (run.role === "handoff") return "handoff";
  return `${run.role}:${run.taskId}`;
}

const priorityRank = (priority: string) => {
  const index = (TASK_PRIORITIES as readonly string[]).indexOf(priority);
  return index < 0 ? TASK_PRIORITIES.length : index;
};

export function decide(s: ChainSnapshot): Action[] {
  const { chain, config, now } = s;
  const actions: Action[] = [];
  const tz = chainTimeZone(chain);
  const today = dayKey(now, tz);
  // Executor runs of a task today whose process did not start (PLG-246): past SPAWN_FAILURES_PER_DAY a failure as any other.
  const spawnFailuresToday = (taskId: string) =>
    s.runsToday.filter((r) => r.taskId === taskId && r.role === "executor" && isSpawnFailed(r) && dayKey(r.startedAt, tz) === today).length;
  const label = (key: LabelKey) => labelName(config, key);
  const has = (task: TaskView, key: LabelKey) => task.labels.includes(label(key));
  const blockedInTodo = (task: TaskView) => isBlocked(task, has);
  const openBlockers = (task: TaskView) => task.blocks?.open ?? [];
  // Sub-tasks with an item of the owner's zone (PLG-153): off the queue until his «да».
  const ownerZone = ownerZoneHolds(s);
  const ownerHeld = (task: TaskView) => ownerZone.get(task.id)?.held === true;
  // A Todo task an executor may take: counted for todoMin, fit to be named first.
  const isReadyTodo = (task: TaskView) =>
    task.status === "todo" && !has(task, "question") && !has(task, "owner") && !has(task, "epic") && !blockedInTodo(task) && !ownerHeld(task);
  const journal = (text: string, onceKey?: string, event?: EventType, taskId?: string, actor?: string) =>
    actions.push({ kind: "journal", text, onceKey, event, taskId, actor });

  if (!chain.enabled) return actions;
  // Pause (button, `paseo-tasks relay pause`, or paused in relay.json): runs at work
  // finish their turn and are read as usual; nothing new starts and no agent is prompted.
  const paused = s.state.paused ?? chain.paused;
  if (!s.home) {
    journal(`Задача-дом ${chain.homeTask} не найдена: цепочка не работает.`, `nohome:${chain.id}:${today}`, "error");
    return actions;
  }
  const home = s.home;

  const tasks = s.tasks.filter((t) => t.id !== home.id);
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  const byKey = new Map(s.tasks.map((t) => [t.key.toUpperCase(), t]));
  const closed = new Set<string>();
  // Tasks whose check failed in this pass (the run is not in taskRuns yet).
  const failedNow = new Set<string>();
  const touched = new Set<string>();
  const busy = new Set<string>();
  // Acceptances that wake the director at once (PLG-300), by task: one case per task and pass.
  // `since`: when the case arose — a «Директор: …» or the owner's answer after it means it is in hand.
  const approveCases = new Map<string, { task: TaskView; caseKey: string; since: string; what: string; detail: string | null }>();
  let chainWorking = 0;
  let handoffOpen = false;
  // The handoff's choice as of now: a handoff that answers in this pass changes it before the
  // queue and the next handoff are decided (PLG-66: s.state is the value before this pass).
  let firstTaskId = s.state.firstTaskId;
  let launchesLeft = chain.limits.launchesPerDay - s.runsToday.length;
  const allRuns = (taskId: string) => {
    const known = s.taskRuns.get(taskId) ?? [];
    const open = s.openRuns.filter((r) => r.taskId === taskId && !known.some((k) => k.id === r.id));
    return [...known, ...open];
  };
  // A task held in the queue (PLG-156): one feed line per task and reason until the task's next run —
  // not once a day per project, so every task that waits is named, and a pass that holds it again
  // says nothing new. `reason` is the kind of hold (project-limit, …); the text says what holds it.
  const holdNote = (task: TaskView, reason: string, text: string) => {
    const last = allRuns(task.id).reduce<RelayRun | null>((a, r) => (a && a.startedAt >= r.startedAt ? a : r), null);
    journal(text, `hold:${reason}:${task.id}:${last?.id ?? "none"}`, "note", task.id);
  };

  const close = (run: RelayRun, outcome: RunOutcome, extra: { detail?: string; reportCommentId?: string | null; suggestion?: string | null } = {}) => {
    closed.add(run.id);
    touched.add(run.taskId);
    actions.push({ kind: "closeRun", runId: run.id, outcome, ...extra });
  };
  // Notifications (§19d; lists of questions, PLG-49): "decision" — what the next step of the ladder
  // (the director) must decide, human text; "digest" — automation trouble. Routes: relay.json `notify`.
  // The rest is the feed.
  const decision = (task: TaskView, message: string, onceKey: string) =>
    actions.push({ kind: "notify", channel: "decision", taskKey: task.key, message: `«${task.title}» (${task.key}): ${message}`, onceKey });
  const digest = (taskKey: string, message: string, onceKey: string, holdMinutes?: number) =>
    actions.push({ kind: "notify", channel: "digest", taskKey, message, onceKey, ...(holdMinutes ? { holdMinutes } : {}) });
  const setStatus = (task: TaskView, patch: { status?: TaskStatus; add?: LabelKey[]; remove?: LabelKey[] }) => {
    touched.add(task.id);
    actions.push({ kind: "setStatus", taskId: task.id, status: patch.status, addLabels: patch.add, removeLabels: patch.remove });
  };
  const archive = (run: RelayRun, ownWorkspace: boolean) => {
    if (run.agentId) actions.push({ kind: "archiveAgent", runId: run.id, agentId: run.agentId, workspaceId: run.workspaceId, archiveOwnWorkspace: ownWorkspace });
  };
  const presetFor = (name: string) => s.presets.find((p) => p.name === name) ?? null;
  // Providers that refused with "usage limit" (PLG-36): known before this pass, and with this pass's refusals.
  const recentRuns = [...new Map([...[...s.taskRuns.values()].flat(), ...s.openRuns].map((r) => [r.id, r])).values()];
  const openRefusals = new Set(s.openRuns.filter(isLimitRefusal).map((r) => r.id));
  // ZeroSub's free accounts (PLG-80): a refusal while it has one is not a closed provider.
  const room = s.accountRoom ?? null;
  const limitsBefore = providerLimits(recentRuns.filter((r) => !openRefusals.has(r.id)), now, undefined, room);
  // Providers switched off in relay.json (PLG-266) are out in every role, whatever their runs say.
  const limits = withDisabledProviders(providerLimits(recentRuns, now, undefined, room), disabledProviders(chain), now);
  const limitReported = new Set<string>();
  const chooseCtx = { chain, presets: s.presets, limits, room, timeZone: tz };
  // A probe after the window is one launch: the rest of this pass treats the provider as out.
  const launchedOn = (choice: { probe?: string }) => {
    const limit = choice.probe ? limits.get(choice.probe) : undefined;
    if (limit) limits.set(limit.provider, { ...limit, state: "out", why: "проба идёт" });
  };
  // A refusal for quota is the provider's, not the task's: one error per provider and window,
  // the task's own line is a note.
  const limitRefusal = (run: RelayRun, task: TaskView | undefined): boolean => {
    if (!run.provider || !isLimitRefusal(run)) return false;
    const provider = providerKey(run.provider);
    const known = limitsBefore.get(provider)?.state === "out" || limitReported.has(provider);
    limitReported.add(provider);
    if (!known) {
      const text = (run.lastError ?? run.detail ?? "").slice(0, 120);
      const free = room?.get(provider) ?? [];
      const after = limits.get(provider);
      if (after?.disabled) {
        // An agent started before the switch (or by hand) hit the limit: no fresh launch goes there anyway.
        journal(`Провайдер ${provider}: лимит провайдера (${text}); он ${DISABLED_WHY}, новых запусков на нём и так нет.`, `provider-limit:${provider}:${run.id}`, "note", task?.id);
      } else if (after?.state === "probe" && free.length > 0) {
        // ZeroSub has marked the refused account and starts the next agent on another one.
        journal(`Провайдер ${provider}: лимит аккаунта (${text}). В ZeroSub свободен ${roomNames(free)} — следующий запуск сразу на ${provider}.`, `provider-limit:${provider}:${run.id}`, "note", task?.id);
      } else {
        journal(
          `Провайдер ${provider}: лимит провайдера (${text}). ${after?.zerosub ? "В ZeroSub нет свободного аккаунта: запуски на нём ждут, пока он появится; " : `Следующие ${PROVIDER_LIMIT_MINUTES} мин `}свежие запуски — на заготовках других провайдеров${after?.zerosub ? "" : ", потом одна проба"}.`,
          `provider-limit:${provider}:${run.id}`,
          "error",
          task?.id,
        );
      }
    }
    return true;
  };
  // Every launch takes its preset from the one choice point (§19a).
  const choose = (request: PresetRequest) => {
    const choice = choosePreset(request, chooseCtx);
    return typeof choice === "string" ? null : choice;
  };
  const executorWorkspace = (taskId: string): string | null => {
    const fromRuns = allRuns(taskId).filter((r) => r.role === "executor" && r.workspaceId).at(-1)?.workspaceId;
    if (fromRuns) return fromRuns;
    const reviewerAgents = new Set(allRuns(taskId).filter((r) => r.role === "reviewer").map((r) => r.agentId));
    const task = byId.get(taskId);
    return task?.threads.filter((t) => t.workspaceId && !reviewerAgents.has(t.threadId)).at(-1)?.workspaceId ?? null;
  };
  const executorReport = (taskId: string): string | null =>
    allRuns(taskId).filter((r) => r.role === "executor" && r.reportCommentId).at(-1)?.reportCommentId ?? null;
  // A task back on rework (label `rework`): the reviewer's remarks of the last return, for a
  // continuation that starts again after the reworking executor was gone (PLG-140).
  const reworkNote = (task: TaskView): string | null =>
    has(task, "rework") ? allRuns(task.id).filter((r) => r.role === "reviewer" && r.outcome === "returned" && r.reportCommentId).at(-1)?.reportCommentId ?? null : null;
  // A dispute (PLG-194): the last executor or reviewer run is a reviewer's return over maxReworks —
  // the relay held the task with question and asked the director (onReviewer). Not after a later executor.
  const inDispute = (task: TaskView): boolean => {
    const runs = allRuns(task.id).filter((r) => r.role === "executor" || r.role === "reviewer").sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const last = runs.at(-1);
    if (!last || last.role !== "reviewer" || last.outcome !== "returned") return false;
    return runs.filter((r) => r.role === "reviewer" && r.outcome === "returned").length > chain.limits.maxReworks;
  };
  // «01:07» today, «2026-12-28 01:07» before: when the daemon started again.
  const restartedAt = () => {
    const at = s.relayStartedAt ?? new Date(now).toISOString();
    return dayKey(at, tz) === today ? clock(at, tz) : `${dayKey(at, tz)} ${clock(at, tz)}`;
  };

  const reportFields = (run: RelayRun, task: TaskView | undefined) => {
    const last = ownComments(task, run).at(-1);
    const suggestion = last ? parseSuggestion(last.body) : null;
    return {
      reportCommentId: last?.id ?? null,
      suggestion: suggestion ? `${suggestion.key ?? "нет"}${suggestion.why ? ` — ${suggestion.why}` : ""}` : null,
    };
  };

  // ── ZeroSub continuations (PLG-94, continuation.ts) ─────────────────
  // A continuation seen in this pass gets a run of its own in act; until the next pass brings that
  // run, it is counted by hand among those at work.
  const carriedOn: { task: TaskView; agent: LiveAgent }[] = [];
  // A continuation at work that gets no run: beside a later run of the relay (two agents in one
  // folder) or on a task the queue does not give out.
  const strays: { task: TaskView; agent: LiveAgent }[] = [];
  // Continuations of the product, the lead, the director and the handoff (PLG-136): adopted in this
  // pass or at work beside a later run. Not an executor's slot: counted on the board like their roles.
  const carriedOther: LiveAgent[] = [];
  const straysOther: LiveAgent[] = [];
  // The turns carried on in this pass, by the key of their role (turnKey): no retry of them now.
  const carriedTurns = new Set<string>();
  const adoptContinuation = (ofRun: RelayRun, task: TaskView, agent: LiveAgent, back = false) => {
    touched.add(task.id);
    const worker = ofRun.role === "executor" || ofRun.role === "reviewer";
    if (worker) carriedOn.push({ task, agent });
    else {
      carriedOther.push(agent);
      carriedTurns.add(turnKey(ofRun));
    }
    actions.push({
      kind: "adoptContinuation",
      role: ofRun.role,
      ...(worker ? {} : { reason: ofRun.reason }),
      taskId: task.id,
      agentId: agent.id,
      ofRunId: ofRun.id,
      attempt: ofRun.attempt,
      presetName: ofRun.presetName,
      workspaceId: agent.workspaceId ?? ofRun.workspaceId,
      turn: turnOf(agent),
      ...(back ? { back: true } : {}),
    });
  };

  // ZeroSub carried the session of a product, a lead of an epic, the director or the handoff on
  // (PLG-136): the same turn goes on in the new agent. The run closes failed with its own facts (the
  // provider's refusal among them) and the continuation gets a run of the same role and reason —
  // no retry beside it, its answer (comments, «Первой:») is read as the role's. true: carried on.
  const carriedTurn = (run: RelayRun, agent: LiveAgent | undefined, task: TaskView | undefined): boolean => {
    const stopped = run.lastTurn === "failed" || agent?.status === "error" || !agent;
    const next = task && stopped && run.lastTurn !== "canceled" ? continuationOf(s.live, run.agentId) : null;
    if (!next || !task) return false;
    if (run.lastTurn === "failed" || agent?.status === "error") {
      close(run, "failed", { detail: run.lastError ?? "ошибка хода" });
      limitRefusal(run, task);
    } else {
      close(run, "failed", { detail: "сессия закрыта — ход продолжает другой агент" });
    }
    adoptContinuation(run, task, next);
    return true;
  };

  // A failed turn is the end of a run only when no turn followed it (PLG-212, PLG-234): ZeroSub carries a
  // session stopped on its account's limit on in the same agent, a new turn on another account 1–3 s later.
  // "none": the turn did not fail; "again": the agent is at work again — the run goes on as any run at work
  // (the account's limit is still said, once per run); "settling": a pass between the failure and the new
  // turn (the agent idle, in error or gone from the live list for a moment) under FAILED_TURN_SETTLE_MS —
  // the run keeps its place; "failed": no turn followed, the run ends as before.
  const turnFailure = (run: RelayRun, agent: LiveAgent | undefined, task: TaskView | undefined): "none" | "again" | "settling" | "failed" => {
    if (run.lastTurn !== "failed" && agent?.status !== "error") return "none";
    if (agent && isAtWork(agent)) {
      limitRefusal(run, task);
      return "again";
    }
    const settlesAt = failedTurnSettlesAt(run);
    return settlesAt !== null && now < settlesAt ? "settling" : "failed";
  };

  // ── Executor runs ────────────────────────────────────────────────────
  const onExecutor = (run: RelayRun) => {
    const task = byId.get(run.taskId);
    if (!task) return close(run, "canceled", { detail: "задача удалена" });
    // ZeroSub carried this agent's session on in a new agent after it stopped on its account's
    // limit: that agent works on the task in the same place. The run closes with its own facts kept
    // (the provider's refusal among them) and the continuation gets a run of its own; the task stays
    // where it is — not back to Todo with a retry into the same folder.
    const own = run.agentId ? s.live.get(run.agentId) : undefined;
    const stopped = run.lastTurn === "failed" || own?.status === "error" || !own;
    const carried = stopped && run.lastTurn !== "canceled" ? continuationOf(s.live, run.agentId) : null;
    if (carried) {
      if (run.lastTurn === "failed" || own?.status === "error") {
        close(run, "failed", { detail: run.lastError ?? "ошибка хода" });
        limitRefusal(run, task); // the provider's limit is said as after any failure
      } else {
        close(run, "silent", { ...reportFields(run, task), detail: "сессия закрыта — работу продолжает другой агент" });
      }
      adoptContinuation(run, task, carried);
      return;
    }
    const agent = own;
    const report = () => reportFields(run, task);
    // The status changed, but the agent is still in its turn (or waits for a permission): it may
    // still write in its folder. The run stays open and keeps its place and the shared folder
    // until the turn ends; the close comes on a later pass (after a restart too: the run is in SQLite).
    const stillAtWork = () => {
      if (!agent || (!WORKING.has(agent.status) && agent.pendingPermissionIds.length === 0)) return false;
      holdSlot(run, task);
      notifyPermissions(task, agent);
      return true;
    };
    switch (task.status) {
      case "done": {
        const change = lastStatusChange(task, "done");
        if (run.agentId && change?.author.includes(run.agentId)) {
          // In Progress and In Review are different agents: Done is the reviewer's.
          setStatus(task, { status: "in_review" });
          actions.push({
            kind: "comment",
            taskId: task.id,
            onceKey: `done-by-executor:${run.id}`,
            body: "Эстафета: Done ставит проверяющий. Задача возвращена в In Review, проверка запустится сама.",
          });
        }
        if (stillAtWork()) return;
        return close(run, "reported", report());
      }
      case "in_review":
        if (stillAtWork()) return;
        return close(run, "reported", report());
      case "canceled":
        if (stillAtWork()) return;
        return close(run, "canceled", { detail: "задачу отменили" });
      case "on_hold":
        if (stillAtWork()) return;
        return close(run, has(task, "question") ? "question" : "waiting", has(task, "question") ? report() : { ...report(), detail: WAITS_FOR_PEOPLE });
      case "todo":
        if (stillAtWork()) return;
        // Waits for another task (§15): blocked tasks stay in Todo; stage 1 marks them with `waiting`.
        // Once unblocked, the queue carries it on as a continuation (PLG-111, «Waited for another task»).
        if (has(task, "ask-lead") && !has(task, "waiting") && openBlockers(task).length === 0) {
          // Stopped itself to wait for its lead (PLG-158): carried on in its workspace once answered.
          const fields = report();
          actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "ask-lead", workspaceId: run.workspaceId ?? executorWorkspace(task.id), reportCommentId: fields.reportCommentId ?? executorReport(task.id), note: null } });
          return close(run, "waiting", { ...fields, detail: WAITS_FOR_LEAD });
        }
        if (blockedInTodo(task)) return close(run, "waiting", { ...report(), detail: task.wait && has(task, "waiting") ? WAITS_FOR_TIME : WAITS_FOR_TASK });
        return close(run, "canceled", { detail: `задачу вернули в ${STATUS_LABELS[task.status]}` });
      case "backlog":
        if (stillAtWork()) return;
        return close(run, "canceled", { detail: `задачу вернули в ${STATUS_LABELS[task.status]}` });
    }
    if (!agent && closedWithDaemon(run, agent, s)) {
      // Closed with the daemon (PLG-140, restart.ts): no work of the task, and nobody to wait for.
      // Back to the queue as a continuation in this pass; the run is not counted against the day.
      // Read before the turn's end the relay saw (PLG-246): the relay stops with the daemon and does not
      // see the last turn. FVP-39 29.12: its last seen turn was canceled by a --notify comment, the next
      // one failed while the relay was down — read as the owner's stop, the task stood 15 hours.
      const fields = report();
      close(run, "silent", { ...fields, detail: CLOSED_WITH_DAEMON });
      setStatus(task, { status: "todo" });
      actions.push({
        kind: "putResume",
        resume: { taskId: task.id, reason: "restart", workspaceId: run.workspaceId ?? executorWorkspace(task.id), reportCommentId: fields.reportCommentId ?? executorReport(task.id), note: reworkNote(task) },
      });
      actions.push({
        kind: "comment",
        taskId: task.id,
        onceKey: `restart:${run.id}`,
        body: `Эстафета: демон перезапущен в ${restartedAt()} — сессия исполнителя закрылась вместе с ним. Задача возвращена в Todo продолжением: новый исполнитель продолжит её в том же рабочем месте и ветке. Этот запуск в дневной лимит задачи не входит.`,
      });
      journal(
        `${task.key}: демон перезапущен в ${restartedAt()} — сессия исполнителя (агент ${run.agentId ?? "?"}) закрыта вместе с ним. Возвращена в Todo продолжением; запуск не считается в дневной лимит задачи.`,
        `restart-line:${run.id}`,
        "status",
        task.id,
      );
      return;
    }
    // In Progress. A canceled turn is the owner's stop only when no turn followed it (PLG-227): a comment
    // with --notify interrupts a working executor's turn and starts a new one — the agent is at work again,
    // and the run, its slot and its continuation on a failure stay.
    if (run.lastTurn === "canceled" && !(agent && isAtWork(agent))) {
      if (run.lastTurnAt && now - Date.parse(run.lastTurnAt) < CANCEL_SETTLE_MS) return holdSlot(run, task);
      return close(run, "canceled", { detail: OWNER_STOPPED });
    }
    // A failed turn is the end of the run only when no turn followed it (PLG-212): ZeroSub carries a
    // session stopped on its account's limit on in the same agent, a new turn 1–3 s later. The agent at
    // work again keeps its run, slot and task In Progress; a pass between the two waits FAILED_TURN_SETTLE_MS.
    const failure = turnFailure(run, agent, task);
    if (failure === "settling") return holdSlot(run, task);
    if (failure === "failed") {
      const error = run.lastError ?? "ошибка хода";
      if (isSpawnError(error) && !isLimitRefusal(run) && spawnFailuresToday(task.id) < SPAWN_FAILURES_PER_DAY) {
        // The agent's process did not start or its launcher went away (PLG-246, restart.ts): the session
        // was cut off, no work of the task failed. Back to the queue as a continuation in this pass, the
        // run not counted against the day nor as a failure; the session, if still listed, to the archive.
        const fields = report();
        close(run, "silent", { ...fields, detail: `${SPAWN_FAILED}: ${error}` });
        setStatus(task, { status: "todo" });
        actions.push({
          kind: "putResume",
          resume: { taskId: task.id, reason: "spawn", workspaceId: run.workspaceId ?? executorWorkspace(task.id), reportCommentId: fields.reportCommentId ?? executorReport(task.id), note: reworkNote(task) },
        });
        if (agent) archive(run, false);
        const at = run.lastTurnAt ? clock(run.lastTurnAt, tz) : "?";
        actions.push({
          kind: "comment",
          taskId: task.id,
          onceKey: `spawn:${run.id}`,
          body: `Эстафета: в ${at} процесс исполнителя не запустился («${error}») — сессия оборвалась без отчёта. Задача возвращена в Todo продолжением: новый исполнитель продолжит её в том же рабочем месте и ветке. Этот запуск в дневной лимит задачи не входит.`,
        });
        journal(
          `${task.key}: процесс исполнителя (агент ${run.agentId ?? "?"}) не запустился в ${at} — «${error}», отчёта нет. Возвращена в Todo продолжением; запуск не считается в дневной лимит задачи.`,
          `spawn-line:${run.id}`,
          "status",
          task.id,
        );
        return;
      }
      close(run, "failed", { detail: error });
      if (limitRefusal(run, task)) {
        // The provider had no quota: no failure of the task (PLG-80). Back to the queue with its
        // workspace, without using up the retry; the choice keeps it off the provider meanwhile.
        setStatus(task, { status: "todo" });
        actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "retry", workspaceId: run.workspaceId, reportCommentId: null, note: error } });
        return;
      }
      if (run.attempt < 2) {
        // The retry goes through the queue, so it obeys concurrency, maxAgents, hours and limits.
        setStatus(task, { status: "todo" });
        actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "retry", workspaceId: run.workspaceId, reportCommentId: null, note: error } });
        return;
      }
      twoFailures(task, run.id, error);
      return;
    }
    // An agent waiting in a lease queue (PLG-199, quiet_reason 'lease-wait') is not stuck: the silence sweep leaves it out.
    if (task.stopped && task.quietReason !== "lease-wait") {
      close(run, "stuck", report());
      actions.push({ kind: "comment", taskId: task.id, onceKey: `stuck:${run.id}`, body: "Эстафета: исполнитель застрял (толчок не помог), место освобождено." });
      digest(task.key, `${task.key} «${task.title}»: исполнитель застрял, место освобождено.`, `notify:stuck:${run.id}`);
      return;
    }
    if (!agent) {
      close(run, "silent", { ...report(), detail: "сессия закрыта без отчёта" });
      actions.push({ kind: "comment", taskId: task.id, onceKey: `silent:${run.id}`, body: "Эстафета: сессия исполнителя закрыта без отчёта и статуса." });
      return;
    }
    holdSlot(run, task);
    notifyPermissions(task, agent);
    if (WORKING.has(agent.status) || agent.pendingPermissionIds.length > 0) return;
    if (has(task, "ask-lead")) return waitForLead(run, task, agent, report);
    if (run.lastTurn === "completed" && run.lastTurnAt && now - Date.parse(run.lastTurnAt) >= chain.reportGraceMinutes * MINUTE) {
      actions.push({ kind: "send", agentId: agent.id, text: REPORT_REQUEST, onceKey: `report-request:${run.id}`, nudgeTaskId: task.id });
    }
  };

  // ── Waiting for the lead (PLG-158, §16.3) ───────────────────────────
  // The executor asked («Ведущему:» + ask-lead) and ended its turn, In Progress: it keeps its place,
  // no «отчитайся». The lead's answer with --notify wakes it (upstream); an answer that woke nobody is
  // handed over by the relay. No answer longer than askLeadHoldMinutes → «отчёт и закончи»; after that
  // turn the task goes to Todo + ask-lead with its resume, the session to the archive (its workspace
  // stays) — the answer carries it on through the queue, not the old session beside a new executor.
  const leadAgents = new Set(recentRuns.filter((r) => leadRunOf(r) !== null && r.agentId).map((r) => r.agentId!));
  const askLeadLabel = label("ask-lead");
  const handLeadAnswer = (run: RelayRun, task: TaskView, agent: LiveAgent, answer: CommentView) => {
    const turnAfter = run.lastTurnAt !== null && run.lastTurnAt > answer.createdAt;
    if (!turnAfter && now - Date.parse(answer.createdAt) >= LEAD_ANSWER_GRACE_MS) {
      actions.push({ kind: "send", agentId: agent.id, text: leadAnswerText(task.key, answer), onceKey: `lead-answer-send:${answer.id}`, nudgeTaskId: task.id });
    }
  };
  const waitForLead = (run: RelayRun, task: TaskView, agent: LiveAgent, report: () => ReturnType<typeof reportFields>) => {
    const ask = leadAsk(task, leadAgents, askLeadLabel);
    if (ask?.answer) return handLeadAnswer(run, task, agent, ask.answer);
    const askedAt = ask?.question.createdAt ?? run.lastTurnAt ?? run.startedAt;
    if (now - Date.parse(askedAt) < chain.askLeadHoldMinutes * MINUTE) return;
    if (run.nudgeTurns === null) {
      actions.push({ kind: "send", agentId: agent.id, text: askLeadHoldText(chain.askLeadHoldMinutes), onceKey: `ask-lead-hold:${run.id}`, nudgeRunId: run.id, nudgeTurns: run.turns });
      journal(`${task.key}: ответа ведущего нет дольше ${chain.askLeadHoldMinutes} мин — исполнителю «отчёт и закончи»; затем Todo + ask-lead, ответ продолжит задачу через очередь.`, `ask-lead-hold-line:${run.id}`, "note", task.id);
      return;
    }
    if (run.turns <= run.nudgeTurns && !(run.lastTurnAt && now - Date.parse(run.lastTurnAt) > chain.handoffTimeoutMinutes * MINUTE)) return;
    const fields = report();
    chainWorking -= 1;
    busy.delete(task.id);
    close(run, "waiting", { ...fields, detail: WAITS_FOR_LEAD });
    setStatus(task, { status: "todo" });
    actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "ask-lead", workspaceId: run.workspaceId ?? executorWorkspace(task.id), reportCommentId: fields.reportCommentId ?? executorReport(task.id), note: null } });
    archive(run, false);
    journal(`${task.key}: исполнитель не дождался ведущего — отчёт${fields.reportCommentId ? ` (комментарий ${fields.reportCommentId})` : ""}, место свободно; Todo + ask-lead, сессия в архив, рабочее место остаётся.`, `ask-lead-released:${run.id}`, "status", task.id);
  };

  // Two attempts failed: an automation failure, not the owner's decision. The task waits in Todo
  // and the queue tries again tomorrow (buildQueue skips it today); one digest line.
  const twoFailures = (task: TaskView, runId: string, error: string) => {
    setStatus(task, { status: "todo" });
    journal(`${task.key}: две попытки исполнителя упали (${error}); снова — завтра.`, `two-failures:${runId}`, "error", task.id);
    digest(task.key, `${task.key} «${task.title}»: две попытки исполнителя упали (${error}), повтор завтра.`, `notify:two-failures:${runId}`);
  };

  const holdSlot = (run: RelayRun, task: TaskView) => {
    busy.add(task.id);
    if (run.role !== "handoff") chainWorking += 1;
  };

  // Relay agents should not ask (preset modes); a request is a feed event, and one hanging
  // longer than 30 minutes goes into the daily digest. Both say what the agent asks for (PLG-141).
  const notifyPermissions = (task: TaskView, agent: LiveAgent) => {
    for (const id of agent.pendingPermissionIds) {
      const what = agent.pendingPermissionWhat?.[id];
      const asks = what ? `агент ждёт разрешения: ${what}` : "агент ждёт разрешения.";
      journal(`${task.key}: ${asks}`, `permission:${id}`, "note", task.id);
      digest(task.key, `${task.key} «${task.title}»: ${asks}`, `notify:permission:${id}`, 30);
    }
  };

  // ── Reviewer runs ────────────────────────────────────────────────────
  const onReviewer = (run: RelayRun) => {
    const task = byId.get(run.taskId);
    if (!task) return close(run, "canceled", { detail: "задача удалена" });
    const agent = run.agentId ? s.live.get(run.agentId) : undefined;
    const lastOwn = ownComments(task, run).at(-1);
    const verdict = (lastOwn ? parseVerdict(lastOwn.body) : null) ?? parseVerdict(run.lastMessage ?? "");
    if (verdict) {
      const headNow = s.reviewHeads.get(run.id) ?? null;
      if (run.headBefore && headNow && headNow !== run.headBefore) {
        // An automation failure, never the owner's acceptance: the check runs again in a clean copy.
        // With a copy the guard watches only the reviewer's own commits in it (PLG-28).
        const inCopy = run.headRef?.startsWith('{"copy"') ?? false;
        const what = inCopy ? "проверяющий коммитил в своей копии во время проверки" : "ветка исполнителя изменилась во время проверки";
        close(run, "failed", { detail: what, reportCommentId: lastOwn?.id ?? null });
        journal(`${task.key}: ${what} — вердикт не принят, проверка повторится в чистой копии.`, `head-changed:${run.id}`, "error", task.id);
        failedNow.add(task.id);
      } else if (verdict.verdict === "accepted") {
        close(run, "accepted", { reportCommentId: lastOwn?.id ?? null });
        setStatus(task, { status: "done", remove: ["rework"] });
      } else if (verdict.verdict === "owner") {
        close(run, "owner", { detail: verdict.why, reportCommentId: lastOwn?.id ?? null });
        setStatus(task, { add: ["approve"] });
        approveCases.set(task.id, { task, caseKey: `review:${run.id}`, since: new Date(now).toISOString(), what: `вердикт проверяющего «приёмка владельца»${verdict.why ? ` — ${verdict.why}` : ""}`, detail: lastOwn ? `Проверяющий (комментарий ${lastOwn.id}):\n${lastOwn.body}` : null });
        decision(task, `приёмка: решает директор${verdict.why ? ` — ${verdict.why}` : ""} (проверяющий просит приёмки выше; владелец — если в результате его зона). «Директор: да» в задаче — Done, «Директор: …» с замечаниями — на доработку.`, `notify:owner:${run.id}`);
      } else {
        const returns = allRuns(task.id).filter((r) => r.role === "reviewer" && r.outcome === "returned").length + 1;
        close(run, "returned", { reportCommentId: lastOwn?.id ?? null, detail: `возврат ${returns}` });
        if (returns > chain.limits.maxReworks) {
          setStatus(task, { status: "on_hold", add: ["question"], remove: ["rework"] });
          const history = allRuns(task.id)
            .filter((r) => r.role === "reviewer" && (r.outcome === "returned" || r.id === run.id) && (r.reportCommentId || r.id === run.id))
            .map((r, index) => `${index + 1}) комментарий ${r.id === run.id ? lastOwn?.id ?? "—" : r.reportCommentId}`);
          actions.push({
            kind: "comment",
            taskId: task.id,
            onceKey: `rework-limit:${run.id}`,
            body: `Эстафета: проверяющий вернул задачу ${returns}-й раз, а возвратов не больше ${chain.limits.maxReworks}. Третий круг не запускаю — решение за директором (лестница вопросов): «Директор: принять как есть», «Директор: вернуть — что сделать» или отменить задачу.\n\nЗамечания по кругам:\n${history.join("\n")}`,
          });
          decision(task, `исполнитель и проверяющий не сошлись за ${returns} круга — решает директор, замечания в карточке: «принять как есть», «вернуть: что сделать» или отменить.`, `notify:rework-limit:${run.id}`);
        } else {
          setStatus(task, { status: "todo", add: ["rework"] });
          actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "rework", workspaceId: executorWorkspace(task.id), reportCommentId: executorReport(task.id), note: lastOwn?.id ?? null } });
        }
      }
      archive(run, false);
      return;
    }
    if (task.status !== "in_review") {
      close(run, "canceled", { detail: `задачу перенесли в ${STATUS_LABELS[task.status]}` });
      archive(run, false);
      return;
    }
    const fail = (why: string) => {
      close(run, "failed", { detail: why });
      // One retry on the next preset, through the queue (limits apply); after two the queue waits for tomorrow.
      const quota = limitRefusal(run, task);
      // Stopped on its account's limit: ZeroSub may carry the check on in this agent's copy a moment
      // later (PLG-95). The agent and the copy wait CONTINUATION_WAIT_MS; then they go to the archive.
      if (agent && !quota) archive(run, false);
      // A refusal for the provider's limit is not a failed check of the task (PLG-80).
      if (!quota) failedNow.add(task.id);
      journal(`${task.key}: проверка не удалась (${why}).`, `review-failed:${run.id}`, quota ? "note" : "error", task.id);
    };
    // ZeroSub carried the reviewer's session on in a new agent in its copy (PLG-95): the same check
    // goes on there. The run closes with its own facts (the provider's refusal among them) and the
    // continuation gets a reviewer run of its own — no second check of the task beside it; its verdict
    // is read from its own comments.
    const stopped = run.lastTurn === "failed" || agent?.status === "error" || !agent;
    const carried = stopped && run.lastTurn !== "canceled" ? continuationOf(s.live, run.agentId) : null;
    if (carried) {
      if (run.lastTurn === "failed" || agent?.status === "error") {
        close(run, "failed", { detail: run.lastError ?? "ошибка хода" });
        limitRefusal(run, task);
      } else {
        close(run, "failed", { detail: "сессия закрыта — проверку продолжает другой агент" });
      }
      adoptContinuation(run, task, carried);
      return;
    }
    // ZeroSub carried the check on in the same agent (PLG-234): the same check, no retry beside it.
    const failure = turnFailure(run, agent, task);
    if (failure === "settling") return holdSlot(run, task);
    if (failure === "failed") return fail(run.lastError ?? "ошибка хода");
    if (!agent && closedWithDaemon(run, agent, s)) {
      // Closed with the daemon (PLG-140): no failed check — the queue starts the check again; the run
      // counts neither for «twice failed» nor against the day.
      close(run, "failed", { detail: CLOSED_WITH_DAEMON });
      journal(`${task.key}: демон перезапущен в ${restartedAt()} — сессия проверяющего (агент ${run.agentId ?? "?"}) закрыта вместе с ним; проверка запустится снова, в дневной лимит не входит.`, `restart-line:${run.id}`, "status", task.id);
      return;
    }
    if (!agent) return fail("сессия проверяющего закрыта без вердикта");
    holdSlot(run, task);
    notifyPermissions(task, agent);
    if (WORKING.has(agent.status) || agent.pendingPermissionIds.length > 0) return;
    // The reviewer asked its lead (PLG-158, §16.3): it waits for the answer up to askLeadHoldMinutes
    // without the verdict request; then the usual reminder.
    if (run.lastTurn === "completed" && has(task, "ask-lead") && run.nudgeTurns === null) {
      const ask = leadAsk(task, leadAgents, askLeadLabel);
      if (ask?.answer && !(run.lastTurnAt && run.lastTurnAt > ask.answer.createdAt)) return handLeadAnswer(run, task, agent, ask.answer);
      if (ask && !ask.answer && now - Date.parse(ask.question.createdAt) < chain.askLeadHoldMinutes * MINUTE) return;
    }
    if (run.lastTurn === "completed") {
      if (run.nudgeTurns === null) {
        actions.push({ kind: "send", agentId: agent.id, text: VERDICT_REQUEST, onceKey: `verdict-request:${run.id}`, nudgeRunId: run.id, nudgeTurns: run.turns });
      } else if (run.turns > run.nudgeTurns || (run.lastTurnAt && now - Date.parse(run.lastTurnAt) > chain.handoffTimeoutMinutes * MINUTE)) {
        // A new turn without a verdict, or no new turn at all after the reminder.
        chainWorking -= 1;
        busy.delete(task.id);
        fail("нет вердикта после напоминания");
      }
      return;
    }
    if (now - Date.parse(run.startedAt) > chain.handoffTimeoutMinutes * MINUTE) {
      chainWorking -= 1;
      busy.delete(task.id);
      fail("проверяющий не начал работу");
    }
  };

  // ── Handoff runs ─────────────────────────────────────────────────────
  const onHandoff = (run: RelayRun) => {
    const agent = run.agentId ? s.live.get(run.agentId) : undefined;
    const lastOwn = ownComments(home, run).at(-1);
    const choice = parseFirstChoice(run.lastMessage ?? "") ?? (lastOwn ? parseFirstChoice(lastOwn.body) : null);
    const turnDone = !agent || (!WORKING.has(agent.status) && agent.pendingPermissionIds.length === 0);
    if (choice && turnDone && run.lastTurn !== "failed") {
      const setFirst = (id: string | null) => {
        firstTaskId = id;
        actions.push({ kind: "chainState", patch: { firstTaskId: id } });
      };
      if (choice.key === null) {
        handoffDone(run, lastOwn, true);
        journal(`Передающий: первой нет${choice.why ? ` — ${choice.why}` : ""}.`, undefined, "choice", undefined, run.agentId ?? undefined);
        setFirst(null);
      } else {
        const task = byKey.get(choice.key);
        const problem = !task
          ? "задачи нет в проектах цепочки"
          : task.id === home.id
            ? "это задача-дом"
            : task.status !== "todo"
              ? `статус ${STATUS_LABELS[task.status]}, а нужен Todo`
              : has(task, "question")
                ? "у задачи метка question"
                : has(task, "epic")
                  ? "это эпик — его ведущего запускает эстафета, исполнителю эпик не назвать"
                  : !isReadyTodo(task)
                  ? "задача не готова к работе (owner, epic, waiting или rethink)"
                  : busy.has(task.id)
                  ? "на задаче уже работает агент"
                  : executorDayLimit(s, task.id)
                    ? `сегодня её не запустить: ${executorDayLimit(s, task.id)}`
                    : null;
        // A choice that does not fit is no work found either: the handoff named nothing the queue can run.
        handoffDone(run, lastOwn, problem !== null);
        if (problem) {
          journal(`Передающий выбрал ${choice.key}, выбор не подходит: ${problem}. Очередь идёт по коду.`, undefined, "choice", task?.id, run.agentId ?? undefined);
          setFirst(null);
        } else {
          journal(`Передающий: первой ${choice.key}${choice.why ? ` — ${choice.why}` : ""}.`, undefined, "choice", task!.id, run.agentId ?? undefined);
          setFirst(task!.id);
        }
      }
      close(run, "choice", { suggestion: choice.key ?? "нет", reportCommentId: lastOwn?.id ?? null });
      if (chain.archiveHandoffAgents) archive(run, true);
      return;
    }
    const fail = (why: string) => {
      close(run, "failed", { detail: why });
      // Stopped on its account's limit: ZeroSub may carry the turn on a moment later (PLG-136). The
      // agent waits CONTINUATION_WAIT_MS before the archive, and the retry waits for the next pass:
      // a continuation by then takes the turn over (Continuations of closed runs).
      const quota = limitRefusal(run, home);
      if (agent && !quota) archive(run, true);
      // The retry is launched below with the same limits as a first handoff.
      if (run.attempt < 2) {
        if (!quota) handoffRetryOf = run;
        return;
      }
      handoffDone(run, null, false);
      journal(`Передающий не справился: ${why}. Очередь идёт по коду.`, undefined, "error");
      digest(home.key, `передающий упал дважды (${why}), очередь шла по коду.`, `notify:handoff-failed:${run.id}`);
    };
    if (carriedTurn(run, agent, home)) {
      handoffOpen = true;
      return;
    }
    // ZeroSub carried the turn on in the same agent (PLG-234): its «Первой:» is the handoff's, no retry.
    const failure = turnFailure(run, agent, home);
    if (failure === "settling") {
      handoffOpen = true;
      return;
    }
    if (failure === "failed") return fail(run.lastError ?? "ошибка хода");
    if (!agent) return fail("сессия передающего закрыта без ответа");
    if (agent.pendingPermissionIds.length > 0) notifyPermissions(home, agent);
    if (now - Date.parse(run.startedAt) > chain.handoffTimeoutMinutes * MINUTE && agent.pendingPermissionIds.length === 0) {
      return fail(`молчит дольше ${chain.handoffTimeoutMinutes} мин`);
    }
    if (turnDone && run.lastTurn === "completed") {
      handoffDone(run, lastOwn, false);
      close(run, "none");
      journal("Передающий закончил без строки «Первой:». Очередь идёт по коду.");
      if (chain.archiveHandoffAgents) archive(run, true);
      return;
    }
    handoffOpen = true;
  };

  // Reviewer runs that failed since the task last went to In Review (launch errors included).
  // Failed checks of this In Review stay, today only: after two the queue waits for tomorrow.
  const failedReviews = (task: TaskView) => {
    const since = inReviewSince(task);
    return (s.taskRuns.get(task.id) ?? []).filter((r) => r.role === "reviewer" && r.outcome === "failed" && r.startedAt >= since && dayKey(r.startedAt, tz) === today);
  };
  // Of them, the ones that count for «twice failed»: not the provider's refusals (PLG-80).
  const failedChecks = (task: TaskView) => failedReviews(task).filter((r) => !isLimitRefusal(r) && !isCutOff(r));
  // A handoff whose first attempt failed (now, or in an earlier pass / before a restart) and was not retried yet.
  let handoffRetryOf: RelayRun | null = (() => {
    const runs = (s.taskRuns.get(home.id) ?? []).filter((r) => r.role === "handoff").sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const last = runs.at(-1);
    const openHandoff = s.openRuns.some((r) => r.role === "handoff");
    return last && !openHandoff && last.outcome === "failed" && last.attempt < 2 ? last : null;
  })();

  const reviewRound = (taskId: string) => allRuns(taskId).filter((r) => r.role === "reviewer" && r.outcome === "returned").length + 1;

  // ── Refill from Backlog (§19b) ───────────────────────────────────────
  const inChain = (task: TaskView) => chain.projects.some((p) => p.toUpperCase() === task.prefix.toUpperCase());
  // A Todo task the queue will not start today (runsPerTaskPerDay, two failures: executorDayLimit) is
  // not ready work for todoMin (PLG-135): four such tasks kept the handoff from Backlog all night.
  // A chain out of launchesPerDay is another case: the handoff cannot start either, refill waits for tomorrow.
  const todoHeld = tasks.filter((t) => inChain(t) && isReadyTodo(t) && executorDayLimit(s, t.id) !== null);
  const readyTodo = tasks.filter((t) => inChain(t) && isReadyTodo(t)).length - todoHeld.length;
  const backlog = tasks.filter((t) => inChain(t) && t.status === "backlog" && !has(t, "later"));
  const refillWanted = chain.todoMin > 0 && readyTodo < chain.todoMin && backlog.length > 0;
  // Before PLG-66 the baseline was this fingerprint; a stored one is still honoured once.
  const legacyFingerprint = `${chain.todoMin}|${readyTodo}|${backlog.map((t) => t.id).sort().join(",")}`;
  // What a handoff can take or name: Backlog and Todo of the chain, each task with its labels.
  // A task that leaves them (started, done) gives it nothing new; one that comes in or changes labels does.
  const onBoard = tasks.filter((t) => inChain(t) && (t.status === "backlog" || t.status === "todo"));
  const boardEntry = (t: TaskView) => `${t.status === "backlog" ? "B" : "T"}:${t.id}:${[...t.labels].sort().join("+")}`;
  const boardNow = onBoard.map(boardEntry).sort();
  // Only a task no person holds back is new work: one that comes in with question is not.
  const holdKeys: LabelKey[] = ["question", "owner", "approve", "waiting", "rethink", "later"];
  const openNow = onBoard.filter((t) => !holdKeys.some((k) => has(t, k))).map(boardEntry);
  let refillSeen = s.state.refillSeen;
  const refillAsk = () =>
    refillWanted ? { todo: readyTodo, min: chain.todoMin, ...(todoHeld.length > 0 ? { held: todoHeld.map((t) => t.key) } : {}) } : null;
  const triagedNow = new Set<string>();
  // A handoff ended: what it saw is now the baseline (PLG-66): the board, whether Todo stayed below
  // todoMin after its turn (it refilled what it could), whether it found no work; Backlog picks go to the feed.
  function handoffDone(run: RelayRun, lastOwn: CommentView | undefined | null, noWork: boolean) {
    // Inbox cards it was shown are sorted: moved away, or left to be done in the inbox.
    for (const card of untriagedInbox(s).filter((t) => t.createdAt <= run.startedAt)) {
      triagedNow.add(card.id);
      journal(`Входящие: ${card.key} разобрана, остаётся в ${card.prefix}.`, `inbox:${card.id}`, "note", card.id, run.agentId ?? undefined);
    }
    const baseline = writeBaseline({ min: chain.todoMin, short: readyTodo < chain.todoMin, noWork, board: boardNow });
    if (refillSeen !== baseline) {
      refillSeen = baseline;
      actions.push({ kind: "chainState", patch: { refillSeen: baseline } });
    }
    const picks = [...parseBacklogPicks(run.lastMessage ?? ""), ...(lastOwn ? parseBacklogPicks(lastOwn.body) : [])];
    const seenKeys = new Set<string>();
    for (const pick of picks) {
      if (seenKeys.has(pick.key)) continue;
      seenKeys.add(pick.key);
      const picked = byKey.get(pick.key);
      // Only a task that really left Backlog goes to the feed, once per task (PLG-30): a handoff
      // that named it without moving it, or a later one that names it again, writes nothing new.
      if (picked && picked.status === "backlog") {
        journal(`Передающий назвал ${pick.key} «из бэклога», но задача осталась в Backlog.`, `backlog-unmoved:${run.id}:${pick.key}`, "note", picked.id, run.agentId ?? undefined);
        continue;
      }
      journal(`Из бэклога: ${pick.key}${pick.why ? ` — ${pick.why}` : ""}.`, `backlog:${picked?.id ?? pick.key}`, "backlog", picked?.id, run.agentId ?? undefined);
    }
  }

  // ── Product runs (PLG-49) ────────────────────────────────────────────
  // The product of a direction answers questions from below and ends its turn; one per project.
  const productOpen = new Set<string>();
  const onProduct = (run: RelayRun) => {
    const prefix = productRunOf(run)?.prefix ?? "";
    const task = byId.get(run.taskId);
    const agent = run.agentId ? s.live.get(run.agentId) : undefined;
    const turnDone = !agent || (!WORKING.has(agent.status) && agent.pendingPermissionIds.length === 0);
    const fail = (why: string) => {
      close(run, "failed", { detail: why });
      // On its account's limit the agent waits for ZeroSub's continuation a while (PLG-136).
      if (agent && !limitRefusal(run, task)) archive(run, false);
      journal(`Продакт ${prefix} не справился: ${why}.`, `product-failed:${run.id}`, "error", run.taskId, run.agentId ?? undefined);
    };
    if (carriedTurn(run, agent, task)) {
      productOpen.add(prefix);
      return;
    }
    // ZeroSub carried the turn on in the same agent (PLG-234): the same product's turn.
    const failure = turnFailure(run, agent, task);
    if (failure === "settling") {
      productOpen.add(prefix);
      return;
    }
    if (failure === "failed") return fail(run.lastError ?? "ошибка хода");
    if (!agent) return fail("сессия продакта закрыта без ответа");
    if (task && agent.pendingPermissionIds.length > 0) notifyPermissions(task, agent);
    if (now - Date.parse(run.startedAt) > 2 * chain.handoffTimeoutMinutes * MINUTE && agent.pendingPermissionIds.length === 0) {
      return fail(`молчит дольше ${2 * chain.handoffTimeoutMinutes} мин`);
    }
    if (turnDone && run.lastTurn === "completed") {
      close(run, "reported");
      archive(run, false);
      journal(`Продакт ${prefix} закончил разбор вопросов.`, `product-done:${run.id}`, "run", run.taskId, run.agentId ?? undefined);
      return;
    }
    productOpen.add(prefix);
  };

  // ── Urgent runs (PLG-57): the product or the director on one urgent task ──
  // Not one per project: an urgent case does not wait for the product's other questions.
  // The director on an acceptance (PLG-300) is the same turn: its runs are read here too.
  const urgentOpen = new Set<string>();
  // The director's runs at work (urgent or acceptance): a second one is not started on an acceptance.
  const directorOpen = new Set<string>();
  const onUrgent = (run: RelayRun) => {
    const approve = approveRunOf(run);
    const of = urgentRunOf(run) ?? { stage: "director" as const, prefix: approve!.prefix, taskId: approve!.taskId };
    const onWhat = approve ? "приёмке" : "срочному";
    const who = of.stage === "director" ? "Директор" : `Продакт ${of.prefix}`;
    const keep = () => {
      urgentOpen.add(run.id);
      if (of.stage === "director") directorOpen.add(run.id);
    };
    const task = byId.get(run.taskId);
    const agent = run.agentId ? s.live.get(run.agentId) : undefined;
    const turnDone = !agent || (!WORKING.has(agent.status) && agent.pendingPermissionIds.length === 0);
    const fail = (why: string) => {
      close(run, "failed", { detail: why });
      // On its account's limit the agent waits for ZeroSub's continuation a while (PLG-136).
      if (agent && of.stage === "product" && !limitRefusal(run, task)) archive(run, false);
      journal(`${who} не справился ${approve ? "с приёмкой" : "со срочным"} ${task?.key ?? ""}: ${why}.`, `urgent-failed:${run.id}`, "error", run.taskId, run.agentId ?? undefined);
    };
    if (carriedTurn(run, agent, task)) {
      keep();
      return;
    }
    // ZeroSub carried the turn on in the same agent (PLG-234): the same turn on the urgent task.
    const failure = turnFailure(run, agent, task);
    if (failure === "settling") {
      keep();
      return;
    }
    if (failure === "failed") return fail(run.lastError ?? "ошибка хода");
    if (!agent) return fail("сессия закрыта без ответа");
    if (task && agent.pendingPermissionIds.length > 0) notifyPermissions(task, agent);
    if (now - Date.parse(run.startedAt) > 2 * chain.handoffTimeoutMinutes * MINUTE && agent.pendingPermissionIds.length === 0) {
      return fail(`молчит дольше ${2 * chain.handoffTimeoutMinutes} мин`);
    }
    if (turnDone && run.lastTurn === "completed") {
      close(run, "reported");
      // The director stays: the owner's answer by Telegram comes back to the one who asked.
      if (of.stage === "product") archive(run, false);
      journal(`${who} закончил ход по ${onWhat} ${task?.key ?? ""}.`, `urgent-done:${run.id}`, "run", run.taskId, run.agentId ?? undefined);
      return;
    }
    keep();
  };

  // ── Epic leads (PLG-85, design §16): one turn per step of the epic ───
  // The lead writes the plan (and puts the epic In Review) or slices the approved plan, then ends
  // its turn: closed and archived, the epic's description is its memory for the next step.
  const leadOpen = new Set<string>();
  const onLead = (run: RelayRun) => {
    const of = leadRunOf(run)!;
    const task = byId.get(run.taskId);
    const key = task?.key ?? run.taskId;
    const step = LEAD_STEP[of.phase];
    const agent = run.agentId ? s.live.get(run.agentId) : undefined;
    const turnDone = !agent || (!WORKING.has(agent.status) && agent.pendingPermissionIds.length === 0);
    const fail = (why: string) => {
      close(run, "failed", { detail: why });
      // On its account's limit the agent waits for ZeroSub's continuation a while (PLG-136).
      if (agent && !limitRefusal(run, task)) archive(run, false);
      journal(`Ведущий эпика ${key} не справился (${step}): ${why}.`, `lead-failed:${run.id}`, "error", run.taskId, run.agentId ?? undefined);
    };
    if (carriedTurn(run, agent, task)) {
      leadOpen.add(run.taskId);
      return;
    }
    // ZeroSub carried the turn on in the same agent (PLG-234): the same step of the epic.
    const failure = turnFailure(run, agent, task);
    if (failure === "settling") {
      leadOpen.add(run.taskId);
      return;
    }
    if (failure === "failed") return fail(run.lastError ?? "ошибка хода");
    if (!agent) return fail("сессия ведущего закрыта до конца хода");
    if (task && agent.pendingPermissionIds.length > 0) notifyPermissions(task, agent);
    // A plan takes reading and thinking: twice the product's time (2 × handoffTimeoutMinutes there, 4 × here).
    if (now - Date.parse(run.startedAt) > 4 * chain.handoffTimeoutMinutes * MINUTE && agent.pendingPermissionIds.length === 0) {
      return fail(`молчит дольше ${4 * chain.handoffTimeoutMinutes} мин`);
    }
    if (turnDone && run.lastTurn === "completed") {
      close(run, "reported");
      // After slicing one session goes on between turns (PLG-158, §16.5) up to lead.maxTurns; the
      // wrap turn ends it. Plan and slice: one session per step, as before.
      const keep = of.phase === "run" || of.phase === "final";
      if (!keep) archive(run, false);
      const where = task ? STATUS_LABELS[task.status] : "не найден";
      if (of.phase === "wrap") {
        const turns = recentRuns.filter((r) => r.agentId === run.agentId && leadRunOf(r) !== null).length;
        journal(`Ведущий эпика ${key} заменён после ${turns} ходов (предел ${chain.lead.maxTurns}): журнал дописан, сессия ${run.agentId ?? "?"} в архив; следующее событие эпика получит нового ведущего.`, `lead-replaced:${run.id}`, "run", run.taskId, run.agentId ?? undefined);
        return;
      }
      journal(`Ведущий эпика ${key} закончил ход (${step}): эпик ${where}.`, `lead-done:${run.id}`, "run", run.taskId, run.agentId ?? undefined);
      // The plan step ends with the epic In Review (or a question in it); anything else stalls the epic.
      if (task && of.phase === "plan" && task.status !== "in_review" && !has(task, "question")) {
        decision(task, `ведущий эпика закончил ход без плана на утверждении (эпик ${where}) — посмотри эпик.`, `notify:lead-noplan:${run.id}`);
      }
      return;
    }
    leadOpen.add(run.taskId);
  };

  for (const run of s.openRuns) {
    if (urgentRunOf(run) || approveRunOf(run)) onUrgent(run);
    else if (leadRunOf(run)) onLead(run);
    else if (run.role === "executor") onExecutor(run);
    else if (run.role === "reviewer") onReviewer(run);
    else if (run.role === "product") onProduct(run);
    else onHandoff(run);
  }

  // ── Continuations of closed runs (PLG-94) ───────────────────────────
  // The pass that saw the failure came before ZeroSub started the continuation: the run is closed,
  // the task is back in Todo with its retry, and the continuation works there all the same. It gets
  // a run of its own and the task its place back; the retry waits. A continuation at work that gets
  // no run — beside a later run of the relay (two agents in one folder), or on a task the queue
  // does not give out — is counted as work and said once.
  const runAgents = new Set(recentRuns.map((r) => r.agentId).filter((id): id is string => Boolean(id)));
  const isSessionOf = (task: TaskView, agent: LiveAgent) => runAgents.has(agent.id) || task.threads.some((t) => t.threadId === agent.id);
  for (const task of tasks) {
    if (["done", "canceled"].includes(task.status) || touched.has(task.id)) continue;
    const byStart = (a: RelayRun, b: RelayRun) => a.startedAt.localeCompare(b.startedAt);
    const executors = allRuns(task.id).filter((r) => r.role === "executor").sort(byStart);
    const reviews = allRuns(task.id).filter((r) => r.role === "reviewer").sort(byStart);
    const open = executors.some((r) => !r.endedAt);
    const reviewOpen = reviews.some((r) => !r.endedAt);
    const latest = executors.at(-1);
    const carried = latest?.agentId ? continuationOf(s.live, latest.agentId) : null;
    if (latest && carried && !isSessionOf(task, carried) && carried.status !== "error" && task.status === "todo" && !open) {
      adoptContinuation(latest, task, carried, true);
      // A task waiting for people (question, owner) keeps its status: the labels keep the queue away.
      if (isReadyTodo(task)) setStatus(task, { status: "in_progress" });
      continue;
    }
    // The same for a check (PLG-95): the pass that saw the reviewer fail came before ZeroSub carried it
    // on. The task is still In Review; the continuation gets the run, the queue no second check.
    const lastReview = reviews.at(-1);
    const checkGoesOn =
      task.status === "in_review" && lastReview?.agentId && lastReview.outcome === "failed" && lastReview.startedAt >= inReviewSince(task) && !reviewOpen
        ? continuationOf(s.live, lastReview.agentId)
        : null;
    if (lastReview && checkGoesOn && !isSessionOf(task, checkGoesOn) && checkGoesOn.status !== "error") {
      adoptContinuation(lastReview, task, checkGoesOn);
      continue;
    }
    const seen = new Set<string>();
    for (const run of [...executors, ...reviews]) {
      for (const stray of continuationsOf(s.live, run.agentId)) {
        // A continuation of a continuation hangs under both runs: it is one agent all the same.
        if (seen.has(stray.id) || isSessionOf(task, stray) || !isAtWork(stray)) continue;
        seen.add(stray.id);
        strays.push({ task, agent: stray });
        const beside = open
          ? "исполнителем эстафеты — два агента в одном рабочем месте"
          : reviewOpen
            ? "проверяющим эстафеты — две проверки одной задачи"
            : null;
        journal(
          beside
            ? `${task.key}: продолжение сбойной сессии (${agentLabel(stray)}) работает вместе с ${beside}; нового запуска нет.`
            : `${task.key}: продолжение сбойной сессии (${agentLabel(stray)}) работает, а задача в статусе ${STATUS_LABELS[task.status]} — считаю работой по задаче, ничего не запускаю.`,
          `stray:${stray.id}`,
          beside ? "error" : "note",
          task.id,
        );
      }
    }
  }

  // The same for the handoff, the product, the lead and the director (PLG-136): the pass that saw the
  // turn fail came before ZeroSub carried it on. The newest turn of the role failed and none is open:
  // the continuation gets a run of the same role and reason, the retry does not start. One at work
  // beside a later run of the role is counted on the board and said once; nothing new starts.
  const turns = new Map<string, RelayRun[]>();
  for (const run of recentRuns) {
    if (run.role === "executor" || run.role === "reviewer") continue;
    const k = turnKey(run);
    turns.set(k, [...(turns.get(k) ?? []), run]);
  }
  const strayOtherSeen = new Set<string>();
  // A product's continuation at work with its turn closed and not adopted: the project has its product
  // all the same — no second one launched beside it while it works.
  const productStray = new Set<string>();
  const isClosedTask = (id: string) => ["done", "canceled"].includes(byId.get(id)?.status ?? "canceled");
  for (const [k, list] of turns) {
    const sorted = [...list].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const latest = sorted.at(-1)!;
    const openOne = sorted.find((r) => !r.endedAt && !closed.has(r.id));
    const task = byId.get(latest.taskId);
    if (!task || carriedTurns.has(k)) continue;
    // The turn's work is still there: for a product on several questions, any question of its reason
    // still open — the first one (where its run is kept) may be closed already.
    const product = latest.role === "product" && !urgentRunOf(latest) ? productRunOf(latest) : null;
    const workLeft = product ? product.taskIds.some((id) => !isClosedTask(id)) : !isClosedTask(task.id);
    const goesOn = !openOne && latest.endedAt && latest.outcome === "failed" ? continuationOf(s.live, latest.agentId) : null;
    if (goesOn && !runAgents.has(goesOn.id) && goesOn.status !== "error" && workLeft) {
      adoptContinuation(latest, task, goesOn);
      if (latest.role === "handoff") {
        handoffOpen = true;
        handoffRetryOf = null;
      } else if (urgentRunOf(latest) || approveRunOf(latest)) {
        urgentOpen.add(latest.id);
        if (latest.role === "director") directorOpen.add(latest.id);
      }
      else if (leadRunOf(latest)) leadOpen.add(latest.taskId);
      else productOpen.add(productRunOf(latest)?.prefix ?? "");
      continue;
    }
    const who = roleWho(latest.role, latest.reason, "instrumental");
    for (const run of sorted) {
      for (const stray of continuationsOf(s.live, run.agentId)) {
        if (strayOtherSeen.has(stray.id) || runAgents.has(stray.id) || !isAtWork(stray)) continue;
        strayOtherSeen.add(stray.id);
        straysOther.push(stray);
        if (product && !openOne) productStray.add(product.prefix);
        if (latest.role === "director") directorOpen.add(stray.id);
        journal(
          openOne
            ? `${task.key}: продолжение сбойной сессии (${agentLabel(stray)}) работает вместе с ${who} эстафеты — два агента на одном ходе; нового запуска нет.`
            : `${task.key}: продолжение сбойной сессии (${agentLabel(stray)}) работает, а ход ${roleWho(latest.role, latest.reason, "genitive")} закрыт — считаю работой на доске, ничего не запускаю.`,
          `stray:${stray.id}`,
          openOne ? "error" : "note",
          task.id,
        );
      }
    }
  }

  // A reviewer (PLG-95), a product, a lead or a handoff (PLG-136) that stopped on its account's limit
  // kept its agent (a reviewer its copy too) for ZeroSub. No continuation came in
  // CONTINUATION_WAIT_MS: they go to the archive now (the handoff's own workspace with it).
  for (const run of recentRuns) {
    if (!waitsForContinuation(run) || !run.endedAt || !run.agentId || closed.has(run.id) || !isLimitRefusal(run) || keptForContinuation(run, now)) continue;
    // Still in error: one woken since (the duty's «продолжай») is at work and stays.
    if (s.live.get(run.agentId)?.status !== "error" || continuationsOf(s.live, run.agentId).length > 0) continue;
    archive(run, run.role === "handoff");
  }

  // ── In Progress with nobody alive (PLG-110, orphan.ts) ───────────────
  // Its sessions are closed or in error, their ZeroSub continuations too, and no run of the relay is
  // open: nobody works on it, yet the queue gives out only Todo and the handoff reads it as at work.
  // It goes back to Todo as a continuation — the queue carries it on in the same workspace by the
  // usual rules (a provider with room, the project's limit, the day's runs). The sessions still in
  // error are archived, so that the duty's «лимит сброшен, продолжай» does not wake one beside it.
  // ── Waited for another task (PLG-111, §19i) ─────────────────────────
  // The executor stopped with «Ждёт KEY» (Todo + waiting) and its run closed. When the label is off
  // (the handoff or the product took it off), the task is the same work carried on: a continuation
  // in the executor's workspace with its report, given out by the queue — not a fresh start, and not
  // the old session woken by a comment (comment-route.ts). Runs closed before PLG-111 have no detail.
  const resumed = new Set(s.resumes.map((r) => r.taskId));
  const lastExecutorRun = (taskId: string) => allRuns(taskId).filter((r) => r.role === "executor").sort((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1);
  const stoppedToWait = (run: RelayRun | undefined): run is RelayRun =>
    Boolean(run && run.outcome === "waiting" && (run.detail === null || run.detail === WAITS_FOR_TASK || run.detail === WAITS_FOR_TIME));

  // ── Waited until its time (PLG-35, §15a) ─────────────────────────────
  // `paseo-tasks update KEY --wait-until …` put the task in Todo with `waiting` and a row in
  // relay_waits. Until the time the label keeps it off the queue and todoMin. At the time the label
  // goes, with a comment and a line in the feed; an executor that stopped to wait is carried on in
  // its workspace. The label taken off by hand ends the wait too; a closed task drops it.
  const waitTz = tz;
  for (const task of s.tasks) {
    const wait = task.wait;
    if (!wait) continue;
    const at = formatWaitTime(wait.until, waitTz);
    if (task.status === "done" || task.status === "canceled") {
      actions.push({ kind: "clearWait", taskId: task.id });
      continue;
    }
    if (!has(task, "waiting")) {
      actions.push({ kind: "clearWait", taskId: task.id });
      journal(`${task.key}: ожидание до ${at} снято раньше срока — метки \`waiting\` нет.`, `wait-off:${task.id}:${wait.until}`, "note", task.id);
      continue;
    }
    if (Date.parse(wait.until) > now) continue;
    // Still waits for other tasks (PLG-157): the time is over, the shared label stays until they are Done.
    const stillBlocked = task.blocks?.open ?? [];
    if (stillBlocked.length > 0) {
      actions.push({ kind: "comment", taskId: task.id, body: `Срок ${at} прошёл, но задача ещё ждёт ${stillBlocked.map((b) => b.key).join(", ")} — \`waiting\` остаётся до их Done.`, onceKey: `waited-until-comment:${task.id}:${wait.until}` });
      actions.push({ kind: "clearWait", taskId: task.id });
      journal(`${task.key}: срок ${at} прошёл, ещё ждёт ${stillBlocked.map((b) => b.key).join(", ")}.`, `waited-until:${task.id}:${wait.until}`, "note", task.id);
      continue;
    }
    setStatus(task, { remove: ["waiting"] });
    actions.push({ kind: "comment", taskId: task.id, body: waitedLine(wait, waitTz), onceKey: `waited-until-comment:${task.id}:${wait.until}` });
    actions.push({ kind: "clearWait", taskId: task.id });
    journal(`${task.key}: дождалась срока ${at} — \`waiting\` снята, задача в очереди.`, `waited-until:${task.id}:${wait.until}`, "status", task.id);
    const last = lastExecutorRun(task.id);
    if (task.status === "todo" && !resumed.has(task.id) && !allRuns(task.id).some((r) => r.endedAt === null) && stoppedToWait(last)) {
      actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "wait-until", workspaceId: last.workspaceId ?? executorWorkspace(task.id), reportCommentId: last.reportCommentId ?? executorReport(task.id), note: null } });
      resumed.add(task.id);
    }
  }

  // ── Waited for other tasks (PLG-157, §15, task_blocks) ────────────────
  // server/fork/deps.ts closed the rows and changed the labels; the feed says so once per end of a wait.
  for (const task of tasks) {
    const b = task.blocks;
    if (!b || b.open.length > 0 || !b.resolvedAt || !inChain(task) || task.status === "done" || task.status === "canceled") continue;
    if (b.lastResolution === "done" || b.lastResolution === "unblocked") {
      // A wait until a time still ahead keeps `waiting` (PLG-35): the queue takes it at the time.
      const later = task.wait && Date.parse(task.wait.until) > now ? `, но ещё ждёт срока ${formatWaitTime(task.wait.until, waitTz)} — \`waiting\` остаётся` : " — `waiting` снята, задача первой в очереди";
      journal(`${task.key}: ${b.lastResolution === "done" ? "дождалась блокирующих задач (все Done)" : "ожидание других задач снято вручную"}${later}.`, `unblocked:${task.id}:${b.resolvedAt}`, "status", task.id);
    } else if (b.lastResolution === "canceled" || b.lastResolution === "removed") {
      journal(`${task.key}: блокирующую задачу ${b.lastResolution === "canceled" ? "отменили" : "удалили"} — \`rethink\`, в очередь после разбора.`, `unblocked:${task.id}:${b.resolvedAt}`, "status", task.id);
    }
  }

  for (const task of tasks) {
    if (task.status !== "todo" || touched.has(task.id) || !inChain(task) || has(task, "epic") || blockedInTodo(task) || resumed.has(task.id)) continue;
    const runs = allRuns(task.id);
    if (runs.some((r) => r.endedAt === null)) continue;
    const last = lastExecutorRun(task.id);
    if (!stoppedToWait(last)) continue;
    // A wait until a time taken off early by hand (PLG-35) is carried on as one; a blocker canceled or
    // deleted (PLG-157) as a rethink once the handoff took `rethink` off.
    const byTime = last.detail === WAITS_FOR_TIME;
    const rethought = !byTime && (task.blocks?.lastResolution === "canceled" || task.blocks?.lastResolution === "removed");
    actions.push({ kind: "putResume", resume: { taskId: task.id, reason: byTime ? "wait-until" : rethought ? "rethink" : "waiting", workspaceId: last.workspaceId ?? executorWorkspace(task.id), reportCommentId: last.reportCommentId ?? executorReport(task.id), note: null } });
    journal(`${task.key}: ${byTime ? "ожидание срока снято" : "дождались блокирующих задач"} — продолжение прошлого исполнителя в том же рабочем месте, в работу по очереди.`, `waited:${last.id}`, "note", task.id);
    // The queue gives it out on the next pass, with its resume row.
    touched.add(task.id);
  }

  for (const task of tasks) {
    if (task.status !== "in_progress" || touched.has(task.id) || !inChain(task) || has(task, "epic") || has(task, "ask-lead")) continue;
    const orphanInput = {
      task,
      runs: allRuns(task.id),
      live: s.live,
      now,
      providerOfPreset: (name: string) => presetFor(name)?.providerId ?? null,
      changeAuthor: lastStatusChange(task, "in_progress")?.author ?? null,
      relayAuthor: RELAY_AUTHOR_NAME,
    };
    const orphan = orphanOf(orphanInput);
    if (!orphan) {
      // Kept by the owner's stop, nobody alive this long (PLG-246): not returned — the stop is the
      // owner's — but said once in the feed, so the duty and the director see the task stand.
      const held = ownerStopped(orphanInput.runs) ? orphanOf({ ...orphanInput, ownerStopHolds: false }) : null;
      if (held && now - Date.parse(held.since) >= OWNER_STOP_STALE_MINUTES * MINUTE) {
        const since = dayKey(held.since, tz) === today ? clock(held.since, tz) : `${dayKey(held.since, tz)} ${clock(held.since, tz)}`;
        journal(
          `${task.key}: в In Progress без живого исполнителя с ${since} — ${sessionsText(held.sessions)}${pastText(held.past)}. Последний ход записан как остановленный владельцем, поэтому эстафета её сама не возвращает. Вернуть в очередь — \`paseo-tasks update ${task.key} --status todo\`; владелец не останавливал — баг в PLG.`,
          `owner-stop-stale:${task.id}:${held.since}`,
          "error",
          task.id,
        );
      }
      continue;
    }
    const who = sessionsText(orphan.sessions) + pastText(orphan.past);
    const since = dayKey(orphan.since, tz) === today ? clock(orphan.since, tz) : `${dayKey(orphan.since, tz)} ${clock(orphan.since, tz)}`;
    setStatus(task, { status: "todo" });
    actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "orphan", workspaceId: orphan.workspaceId, reportCommentId: orphan.reportCommentId, note: reworkNote(task) } });
    for (const gone of orphan.sessions) {
      if (gone.errored) actions.push({ kind: "archiveAgent", runId: null, taskId: task.id, agentId: gone.agentId, workspaceId: null, archiveOwnWorkspace: false });
    }
    actions.push({
      kind: "comment",
      taskId: task.id,
      onceKey: `orphan-comment:${task.id}:${orphan.since}`,
      body: `Эстафета: у задачи нет живого исполнителя с ${since} — ${who}. Задача возвращена в Todo продолжением: новый исполнитель продолжит её в том же рабочем месте и ветке, когда у провайдера будет место.`,
    });
    journal(
      `${task.key}: в In Progress без живого исполнителя с ${since} — ${who}. Возвращена в Todo продолжением; запуск — по очереди, когда у провайдера будет место.`,
      `orphan:${task.id}:${orphan.since}`,
      "error",
      task.id,
    );
  }

  // ── Owner acceptance (In Review + approve) ───────────────────────────
  const awaitingOwner = new Set<string>();
  for (const task of tasks) {
    if (task.status !== "in_review" || touched.has(task.id)) continue;
    const since = inReviewSince(task);
    const lastReview = (s.taskRuns.get(task.id) ?? []).filter((r) => r.role === "reviewer" && r.endedAt).at(-1);
    if (!lastReview || lastReview.outcome !== "owner" || lastReview.startedAt < since) continue;
    awaitingOwner.add(task.id);
    // The answer may come in this task or, from a batched message, in another one as «KEY: да».
    // The director's «да» accepts too (lists of questions, PLG-49).
    const reply = upperAnswers(config, s.tasks, task, lastReview.endedAt!, "accept")[0];
    if (reply) {
      const whose = reply.who === "владелец" ? "владельца" : reply.who === "директор" ? "директора" : reply.who;
      if (isOwnerYes(reply.text)) {
        setStatus(task, { status: "done", remove: ["approve", "rework"] });
        journal(`${task.key}: ${reply.who} принял.`);
      } else {
        setStatus(task, { status: "todo", add: ["rework"], remove: ["approve"] });
        actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "owner-rework", workspaceId: executorWorkspace(task.id), reportCommentId: executorReport(task.id), note: reply.comment.id } });
        journal(`${task.key}: замечания ${whose} — на доработку.`);
      }
    } else if (!has(task, "approve")) {
      setStatus(task, { status: "done", remove: ["rework"] });
      journal(`${task.key}: approve снят — принято.`);
    } else {
      const report = lastReview.reportCommentId ? task.comments.find((c) => c.id === lastReview.reportCommentId) : undefined;
      approveCases.set(task.id, { task, caseKey: `review:${lastReview.id}`, since: lastReview.endedAt!, what: `вердикт проверяющего «приёмка владельца»${lastReview.detail ? ` — ${lastReview.detail}` : ""}`, detail: report ? `Проверяющий (комментарий ${report.id}):\n${report.body}` : null });
    }
  }

  // ── A question answered up the ladder (PLG-49) ──────────────────────
  // «Вопрос:» + question waits On Hold (or in Todo). The director or the product answers in the
  // task («Директор: …», «Продакт: …») or takes the label off: the task goes back to Todo without
  // question, as after the owner's answer. The owner's own answers still wake the handoff (§10.3).
  // Not an epic (its question is the lead's) and not while someone of the relay works on it.
  // A role's comment after which the same role left question on in an On Hold task is no answer
  // (PLG-125): the question is still open — e.g. carried to the owner's batch.
  const questionLabel = label("question");
  for (const task of tasks) {
    if (touched.has(task.id) || !inChain(task) || has(task, "epic") || has(task, "owner")) continue;
    if (task.status !== "on_hold" && task.status !== "todo") continue;
    if (s.openRuns.some((r) => r.taskId === task.id && r.role !== "handoff")) continue;
    if (has(task, "question")) {
      const answer = upperAnswers(config, s.tasks, task, questionSince(task, questionLabel), "answer")
        .filter((a) => a.who !== "владелец" && !(task.status === "on_hold" && questionKeptBy(task, a.comment, questionLabel)))
        .at(-1);
      if (!answer) continue;
      if (inDispute(task)) {
        // The question was the relay's own after maxReworks returns (PLG-194): the answer is the decision.
        const choice = disputeDecision(answer.text);
        if (choice === "accept" && !config.ladder.accept.includes(answer.who)) {
          journal(`${task.key}: ${answer.who} не принимает результат — «принять как есть» в споре решает директор.`, `dispute-not-accepter:${answer.comment.id}`, "note", task.id);
          continue;
        }
        if (choice === "accept") {
          setStatus(task, { status: "done", remove: ["question", "rework"] });
          journal(`${task.key}: спор решён: принято как есть (${answer.who}) — задача в Done.`, `dispute-answer:${answer.comment.id}`, "status", task.id);
        } else if (choice === "cancel") {
          setStatus(task, { status: "canceled", remove: ["question", "rework"] });
          journal(`${task.key}: спор решён: задача отменена (${answer.who}).`, `dispute-answer:${answer.comment.id}`, "status", task.id);
        } else {
          setStatus(task, { status: "todo", add: ["rework"], remove: ["question"] });
          actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "dispute-rework", workspaceId: executorWorkspace(task.id), reportCommentId: executorReport(task.id), note: answer.comment.id } });
          journal(`${task.key}: спор решён: вернуть на доработку (${answer.who}) — задача в Todo с rework.`, `dispute-answer:${answer.comment.id}`, "status", task.id);
        }
        continue;
      }
      setStatus(task, { status: "todo", remove: ["question"] });
      journal(`${task.key}: ответ (${answer.who}) на вопрос — задача в Todo, question снята.`, `ladder-answer:${answer.comment.id}`, "status", task.id);
    } else if (task.status === "on_hold" && !has(task, "approve")) {
      const removed = questionRemoved(task, questionLabel, recentRuns.some((r) => r.role === "product" && productRunOf(r)?.taskIds.includes(task.id)));
      if (removed) {
        setStatus(task, { status: "todo" });
        journal(`${task.key}: question снята (${removed.author}) — задача в Todo.`, `ladder-removed:${task.id}:${removed.at}`, "status", task.id);
        continue;
      }
      // An answer in a watched Telegram chat (PLG-24): the task waited for that person; the plugin only wrote
      // the comment, the queue takes the task on. A question to the owner (question, owner) still waits for him.
      const incoming = chatIncoming(task, lastStatusChange(task, "on_hold")?.at ?? task.createdAt);
      if (!incoming) continue;
      setStatus(task, { status: "todo" });
      journal(`${task.key}: ответ в Telegram-чате ${incoming.chat} — задача в Todo.`, `chat-incoming:${incoming.comment.id}`, "status", task.id);
    }
  }

  // ── Urgent from below (PLG-57, owner 27.12) ─────────────────────────
  // «Срочно:» + urgent: the same ladder as a question, only at once — no waiting for a pass or a
  // slot. The product of the task's project first; it solves («Продакт: …», urgent off) or passes
  // up with «К директору: срочно …» — then the director at once. A product that ended without
  // either, failed twice, or is not configured: the director. The relay never writes to the owner:
  // only the director does. Nobody can be woken — an error for the duty engineer (fallback path).
  const urgentRuns = recentRuns.filter((r) => urgentRunOf(r) !== null);
  const urgentTasks = new Set<string>();
  const urgentWanted: { task: TaskView; stage: UrgentStage; attempt: number; previous: string | null; why: string; since: string }[] = [];
  const urgentStuck = (task: TaskView, stage: UrgentStage, why: string, since: string) => {
    if (now - Date.parse(since) < URGENT_STUCK_MS) return;
    const whom = stage === "director" ? "директора" : `продакта ${task.prefix.toUpperCase()}`;
    journal(
      `${task.key}: срочное не может разбудить ${whom} (${why}). Дежурный инженер: запусти проход директора вне расписания («Директор · проход по доске»).`,
      `urgent-stuck:${task.id}:${stage}:${since}`,
      "error",
      task.id,
    );
    decision(task, `срочное, эстафета не смогла разбудить ${whom} (${why}) — разбери сразу`, `notify:urgent-stuck:${task.id}:${stage}:${since}`);
  };
  for (const task of tasks) {
    if (!inChain(task) || !has(task, "urgent") || ["done", "canceled"].includes(task.status)) continue;
    const raised = task.comments.filter((c) => c.kind !== "system" && URGENT_LINE.test(c.body)).at(-1);
    if (!raised) continue; // urgent without «Срочно:» — only the queue's priority
    urgentTasks.add(task.id);
    const tried = (stage: UrgentStage, since: string) =>
      urgentRuns.filter((r) => {
        const of = urgentRunOf(r)!;
        return of.taskId === task.id && of.stage === stage && r.startedAt >= since;
      });
    const up = task.comments.filter((c) => c.kind !== "system" && c.createdAt >= raised.createdAt && urgentToDirector(c.body) !== null).at(-1);
    let since = raised.createdAt;
    let why: string;
    if (up) {
      since = up.createdAt;
      why = "продакт передал «К директору: срочно»";
    } else {
      if (upperAnswers(config, s.tasks, task, raised.createdAt, "answer").length > 0) continue;
      const product = tried("product", raised.createdAt);
      // At work, ended in this pass, or carried on by ZeroSub in this pass (PLG-136).
      if (product.some((r) => r.endedAt === null) || carriedTurns.has(`urgent:${task.id}:product`)) continue;
      const failed = product.filter((r) => r.outcome === "failed");
      if (product.some((r) => r.outcome !== "failed")) why = `продакт ${task.prefix.toUpperCase()} закончил ход без ответа`;
      else if (failed.length >= 2) why = `продакт ${task.prefix.toUpperCase()} дважды не справился`;
      else if (!chain.product) why = "продакта нет (presets.product)";
      else {
        urgentWanted.push({ task, stage: "product", attempt: failed.length + 1, previous: failed.at(-1)?.presetName ?? null, why: "срочное снизу", since });
        continue;
      }
    }
    // The director's stage: answered by the director (or the owner) — done.
    if (upperAnswers(config, s.tasks, task, since, "answer").some((a) => a.who !== "продакт")) continue;
    const director = tried("director", since);
    if (director.some((r) => r.endedAt === null || r.outcome !== "failed") || carriedTurns.has(`urgent:${task.id}:director`)) continue;
    if (director.length >= 2) {
      urgentStuck(task, "director", "директор дважды не справился", director.at(-1)!.startedAt);
      continue;
    }
    if (!chain.director) {
      urgentStuck(task, "director", "нет заготовки директора (presets.director)", since);
      continue;
    }
    urgentWanted.push({ task, stage: "director", attempt: director.length + 1, previous: director.at(-1)?.presetName ?? null, why, since });
  }

  // ── Questions from below → the product of the direction (PLG-49) ────
  // Steps are not skipped: a «Вопрос:» goes to the product of the task's project (a launch with the
  // skill skills.lead), not to the director. The product answers («Продакт: …» + Todo) or passes it
  // up with «К директору: …» — then one notice to the director's inbox. A product that ended without
  // either, failed twice, or is not configured: the question goes to the director too. An epic's
  // question is its lead's (the product itself) and goes to the director at once.
  const productRuns = recentRuns.filter((r) => r.role === "product");
  const givenTo = (r: RelayRun, prefix: string, taskId: string) => {
    const of = productRunOf(r);
    return of !== null && of.prefix === prefix && of.taskIds.includes(taskId);
  };
  const productQuestions = new Map<string, TaskView[]>();
  const askedOf = new Map<string, OpenQuestion>();
  const short = (text: string) => {
    const line = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
    return line.length > 200 ? `${line.slice(0, 200)}…` : line;
  };
  for (const task of tasks) {
    if (touched.has(task.id) || !inChain(task) || !has(task, "question") || ["backlog", "done", "canceled"].includes(task.status)) continue;
    // An urgent case goes its own faster way (above); its product sees the question too.
    if (urgentTasks.has(task.id)) continue;
    // The open question (PLG-103): a «Вопрос:» line, else the label alone — the last own comment or a stand-in.
    const open = openQuestion(config, s.tasks, task, questionLabel, recentRuns);
    const lastLine = task.comments.filter(isQuestionComment).at(-1);
    const since = open?.comment.createdAt ?? lastLine?.createdAt ?? questionSince(task, questionLabel);
    const up = task.comments.filter((c) => c.kind !== "system" && c.createdAt >= since && toDirector(c.body) !== null).at(-1);
    if (up) {
      // Answered by the director, or carried further up by it («Директор: в пачку владельцу …», PLG-125): no notice.
      if (upperAnswers(config, s.tasks, task, up.createdAt, "accept").length === 0 && ladderHandoffs(task, up.createdAt, config.ladder.accept).length === 0) {
        decision(task, `вопрос к директору от продакта: ${short(toDirector(up.body)!)}`, `notify:to-director:${up.id}`);
      }
      continue;
    }
    if (!open) continue;
    // The label alone with owner or approve: the case already waits for the owner or for acceptance up the ladder.
    if (open.by !== "line" && (has(task, "owner") || has(task, "approve"))) continue;
    const asked = open.comment;
    const text = short(questionText(open));
    if (has(task, "epic")) {
      decision(task, `вопрос ведущего эпика — решает директор: ${text}`, `notify:question:${asked.id}`);
      if (open.by === "line" && EPIC_ACCEPTANCE_LINE.test(asked.body)) {
        approveCases.set(task.id, { task, caseKey: `epic:${asked.id}`, since: asked.createdAt, what: "ведущий просит приёмки эпика («Вопрос: директору — приёмка эпика», question)", detail: `Ведущий (комментарий ${asked.id}):\n${asked.body}` });
      }
      continue;
    }
    if (s.openRuns.some((r) => r.taskId === task.id && r.role !== "product")) continue;
    if (open.by !== "line") {
      journal(
        `${task.key}: метка question без комментария «Вопрос:» — ${open.by === "comment" ? "вопросом считаю последний комментарий" : "комментариев нет, вопрос — сама метка"}.`,
        `question-unmarked:${asked.id}`,
        "note",
        task.id,
      );
    }
    const prefix = task.prefix.toUpperCase();
    // Only the runs that were given this question (PLG-49 check): a run on another task of the
    // project is not an attempt at this one.
    const tried = productRuns.filter((r) => givenTo(r, prefix, task.id) && r.startedAt >= asked.createdAt);
    // At work, or finished in this pass (its answers are read on the next one), or its turn carried
    // on by ZeroSub in this pass (PLG-136).
    if (tried.some((r) => r.endedAt === null) || (carriedTurns.has(`product:${prefix}`) && tried.length > 0)) continue;
    if (tried.some((r) => r.outcome !== "failed")) {
      decision(task, `продакт ${prefix} не ответил на вопрос — решает директор: ${text}`, `notify:question:${asked.id}`);
      continue;
    }
    if (tried.length >= 2) {
      decision(task, `продакт ${prefix} дважды не справился — вопрос решает директор: ${text}`, `notify:question:${asked.id}`);
      continue;
    }
    askedOf.set(task.id, open);
    productQuestions.set(prefix, [...(productQuestions.get(prefix) ?? []), task]);
  }

  // ── Epic plan (§16.2; PLG-49) ────────────────────────────────────────
  // The lead puts the epic In Review with its plan: the code sets approve and the director gets one
  // notice. The director's «да» approves (the owner's too); other words are remarks. Items of the
  // owner's zone in the plan (lines with «зона владельца») do not hold it (owner 28.12, AUT-3;
  // PLG-153): the hand-over names them, each waits for the owner in its own sub-task (below).
  // Approved or remarks → back In Progress for the lead, without approve.
  // The feed line has its own once-key (`…-line:`): the comment comes first in the actions and would
  // take a shared key, leaving no line (PLG-155).
  // Sessions of the relay's own runs: their «Владелец DD.MM: …» is no record of the owner's word.
  const relayThreads = new Set(recentRuns.map((r) => r.agentId).filter((id): id is string => Boolean(id)));
  for (const task of tasks) {
    if (task.status !== "in_review" || touched.has(task.id) || !inChain(task) || !has(task, "epic")) continue;
    const since = inReviewSince(task);
    const plan = planDecision(config, s.tasks, task, since, label("approve"), isOwnerYes, relayThreads);
    if (plan.kind === "wait") {
      if (!has(task, "approve")) setStatus(task, { add: ["approve"] });
      approveCases.set(task.id, { task, caseKey: `plan:${since}`, since, what: "план эпика на утверждении (эпик In Review, approve)", detail: null });
      decision(task, `план эпика ждёт одобрения — решает директор (пункты зоны владельца ждут его «да» своими подзадачами, план не держат). «Директор: да» в эпике — одобрен, «Директор: …» — правки ведущему.`, `notify:epic-plan:${task.id}:${since}`);
    } else if (plan.kind === "approved") {
      setStatus(task, { status: "in_progress", remove: ["approve"] });
      const items = plan.ownerItems.map((i) => `«${i.length > 160 ? `${i.slice(0, 160)}…` : i}»`);
      const ownerPart = plan.ownerItems.length
        ? `\nЖдут «да» владельца своими подзадачами — в плане зона владельца:\n${plan.ownerItems.map((i) => `- ${i}`).join("\n")}\nТакую подзадачу заведи со строкой в описании «Зона владельца: п. N — что решает владелец»: исполнителю её не выдадут до «да» владельца в ней, вопрос директору уйдёт сам. Остальные подзадачи режь как обычно.`
        : "";
      actions.push({ kind: "comment", taskId: task.id, onceKey: `epic-plan-approved:${task.id}:${since}`, body: `Эстафета: план одобрен (${plan.who}) ${new Date(now).toISOString().slice(0, 10)}${plan.commentId ? `, комментарий ${plan.commentId}` : ""}. Ведущему: строка в журнал решений, режь подзадачи по плану.${ownerPart}` });
      journal(`${task.key}: план эпика одобрен (${plan.who})${items.length ? `; ждут «да» владельца своими подзадачами (${items.length}): ${items.join("; ")}` : ""}.`, `epic-plan-approved-line:${task.id}:${since}`, "status", task.id);
    } else {
      setStatus(task, { status: "in_progress", remove: ["approve"] });
      actions.push({ kind: "comment", taskId: task.id, onceKey: `epic-plan-remarks:${plan.commentId}`, body: `Эстафета: правки к плану (${plan.who}, комментарий ${plan.commentId}). Ведущему: переделай план и верни эпик в In Review.` });
      journal(`${task.key}: правки к плану эпика (${plan.who}) — ведущему.`, `epic-plan-remarks-line:${plan.commentId}`, "status", task.id);
    }
  }

  // ── An item of the owner's zone in a sub-task (PLG-153, design §16.2) ─
  // A Todo sub-task with the line «Зона владельца: п. N — …» is off the queue and todoMin until the
  // owner's «да» in it. The director gets one notice per sub-task («зона владельца: п. N — …») and
  // carries it to the owner in the batch; the owner's other words — one more notice, still held.
  for (const task of tasks) {
    const hold = ownerZone.get(task.id);
    if (!hold || touched.has(task.id) || !inChain(task) || has(task, "epic")) continue;
    const epic = s.tasks.find((t) => t.id === task.parentId);
    const of = epic ? ` (подзадача эпика ${epic.key})` : "";
    if (!hold.answer) {
      journal(`${task.key}: зона владельца — ${hold.item}${of}; исполнителю не выдаётся до «да» владельца, вопрос директору.`, `owner-zone-held:${task.id}`, "note", task.id);
      decision(task, `зона владельца: ${hold.item}${of}. До «да» владельца исполнителю не выдаётся, остальные подзадачи идут. Ответ владельца — в ${task.key}: кнопка бота или строка «Владелец ДД.ММ: «…»».`, `notify:owner-zone:${task.id}`);
    } else if (hold.held) {
      const said = hold.answer.text.length > 160 ? `${hold.answer.text.slice(0, 160)}…` : hold.answer.text;
      journal(`${task.key}: владелец ответил по зоне владельца не «да» — «${said}»; подзадача вне очереди, директору.`, `owner-zone-no:${hold.answer.comment.id}`, "note", task.id);
      decision(task, `владелец ответил по зоне владельца (${hold.item}) не «да»: «${said}». Подзадача вне очереди: поправь её с ведущим (строка «Зона владельца: нет — …» в описании выпустит её в очередь) или отмени.`, `notify:owner-zone-no:${hold.answer.comment.id}`);
    } else {
      journal(`${task.key}: «да» владельца по зоне владельца (${hold.item}) — подзадача в очереди.`, `owner-zone-yes:${hold.answer.comment.id}`, "status", task.id);
    }
  }

  // ── Epic leads wanted (PLG-85, design §16) ──────────────────────────
  // An epic is not an executor's task (it stays out of the queue): the relay starts its lead —
  // the product of the epic's project, preset presets.product, skill skills.lead — on each step.
  // The step is the newest of the epic's move to Todo (→ the plan) and the relay's hand-over
  // comment above (plan approved → slicing, remarks → the plan again). One lead per step; a failed
  // launch or turn is retried once on the fallback preset, a second failure goes to the director.
  const leadRuns = recentRuns.filter((r) => leadRunOf(r) !== null);
  // After slicing (PLG-158): items the epic owes the lead; agentId — the session of the last turn goes on.
  const leadWanted: { task: TaskView; phase: LeadPhase; attempt: number; previous: string | null; items?: LeadItem[]; agentId?: string | null; turns?: number; successor?: boolean }[] = [];
  for (const task of tasks) {
    if (!has(task, "epic") || touched.has(task.id) || !inChain(task) || leadOpen.has(task.id)) continue;
    if (task.status !== "todo" && task.status !== "in_progress") continue;
    if (has(task, "owner") || has(task, "waiting") || blockedInTodo(task)) continue;
    if (s.openRuns.some((r) => r.taskId === task.id)) continue;
    const todoAt = lastStatusChange(task, "todo")?.at ?? task.createdAt;
    const handover = task.comments
      .filter((c) => c.kind === "system" && c.authorName === RELAY_AUTHOR_NAME && c.createdAt >= todoAt && (LEAD_APPROVED_LINE.test(c.body) || LEAD_REMARKS_LINE.test(c.body)))
      .at(-1);
    let since = handover?.createdAt ?? todoAt;
    const phase: LeadPhase = handover && LEAD_APPROVED_LINE.test(handover.body) ? "slice" : "plan";
    // The lead asked «Вопрос:» (+ question) in this step and ended its turn (PLG-85 review round 1):
    // the answer up the ladder («Директор: …», the owner's) or the label taken off starts the step
    // anew — the lead comes back to the same step. Unanswered: the epic waits; the question goes to
    // the director (section above). The relay takes the label off with the answer.
    // Only a question asked during a turn of the lead on this step counts (review round 2): a
    // question by anyone else after the step is over (a sliced epic lives for weeks) starts nothing.
    const turns = leadRuns
      .filter((r) => r.taskId === task.id && leadRunOf(r)?.phase === phase && r.startedAt >= since)
      .map((r) => ({ from: r.startedAt, to: new Date((r.endedAt ? Date.parse(r.endedAt) : now) + LEAD_QUESTION_SLACK).toISOString() }));
    const asked = leadQuestion(config, s.tasks, task, turns, questionLabel);
    if (has(task, "question")) {
      if (!asked?.answer) continue;
      setStatus(task, { remove: ["question"] });
      journal(`${task.key}: ответ (${asked.answer.who}) на вопрос ведущего эпика — question снята, ведущий снова на шаг.`, `lead-answer:${asked.answer.comment.id}`, "status", task.id);
    }
    if (asked?.resumedAt) since = asked.resumedAt;
    const tried = leadRuns.filter((r) => r.taskId === task.id && r.startedAt >= since);
    if (tried.some((r) => r.outcome !== "failed")) continue; // this step had its lead
    // In Progress with no step handed over, no answered question and no failed lead: moved there by hand — not ours.
    if (task.status === "in_progress" && !handover && !asked?.resumedAt && tried.length === 0) continue;
    if (tried.length >= 2) {
      decision(task, `ведущий эпика дважды не справился (${LEAD_STEP[phase]}) — решает директор.`, `notify:lead-failed:${task.id}:${since}`);
      continue;
    }
    leadWanted.push({ task, phase, attempt: tried.length + 1, previous: tried.at(-1)?.presetName ?? null });
  }

  // ── The epic after slicing (PLG-158, design §16.3–§16.5, epic-run.ts) ──
  // Sliced and In Progress: the relay brings its lead what the epic owes it — a «Ведущему:» of a
  // sub-task without an answer, a verdict of a sub-task's check, the answer up the ladder to the lead's
  // own «Вопрос:» — and, when all sub-tasks are closed, the final step. One session of the lead goes on
  // between these turns (a new run on it, the prompt sent) up to lead.maxTurns; then it writes its
  // journal («wrap») and goes to the archive, the next event starts a new lead with the description and
  // what is still unanswered. A failed turn is retried once by a new session (the fallback preset); a
  // second failure goes to the director. An epic the relay never led gets the questions only.
  const RUNNING_PHASES: ReadonlySet<LeadPhase> = new Set<LeadPhase>(["run", "final", "wrap"]);
  const phaseOf = (r: RelayRun) => leadRunOf(r)!.phase;
  for (const task of tasks) {
    if (!has(task, "epic") || task.status !== "in_progress" || touched.has(task.id) || !inChain(task) || leadOpen.has(task.id)) continue;
    if (leadWanted.some((w) => w.task.id === task.id) || has(task, "owner") || has(task, "waiting")) continue;
    if (s.openRuns.some((r) => r.taskId === task.id)) continue;
    const subs = tasks.filter((t) => t.parentId === task.id && t.id !== home.id);
    if (subs.length === 0) continue;
    const leads = leadRuns.filter((r) => r.taskId === task.id).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const running = leads.filter((r) => RUNNING_PHASES.has(phaseOf(r)));
    // The start of the newest turn that took what was owed (not failed; the wrap takes nothing).
    const cursor = leads.filter((r) => r.outcome !== "failed" && phaseOf(r) !== "wrap").at(-1)?.startedAt ?? null;
    // The lead's own «Вопрос:» asked in a turn after slicing; the plan's and the slicing's are above.
    const turns = running.map((r) => ({ from: r.startedAt, to: new Date((r.endedAt ? Date.parse(r.endedAt) : now) + LEAD_QUESTION_SLACK).toISOString() }));
    const asked = turns.length > 0 ? leadQuestion(config, s.tasks, task, turns, questionLabel) : null;
    if (has(task, "question")) {
      if (!asked?.resumedAt) continue; // waits for the answer up the ladder
      setStatus(task, { remove: ["question"] });
      journal(`${task.key}: ответ (${asked.answer?.who ?? "метку сняли"}) на вопрос ведущего эпика — question снята, ответ ведущему.`, `lead-answer:${asked.answer?.comment.id ?? `${task.id}:${asked.resumedAt}`}`, "status", task.id);
    }
    const answer = asked?.resumedAt ? { at: asked.resumedAt, answer: asked.answer, removedBy: asked.answer ? null : "метку question сняли" } : null;
    const items = epicInbox({ subs, runsOf: allRuns, leadAgents, askLeadLabel, cursor, answer });
    const closedAt = cursor !== null ? allClosedAt(subs) : null;
    const wantFinal = closedAt !== null && !leads.some((r) => phaseOf(r) === "final" && r.outcome !== "failed" && r.startedAt >= closedAt);
    // The session of the last turn after slicing, idle: it goes on, or it made maxTurns and is replaced.
    const last = running.at(-1);
    const session = last && last.outcome === "reported" && last.agentId && phaseOf(last) !== "wrap" ? s.live.get(last.agentId) : undefined;
    const idle = session && !WORKING.has(session.status) && session.status !== "error" && session.pendingPermissionIds.length === 0 ? session : undefined;
    const sessionTurns = idle ? leads.filter((r) => r.agentId === idle.id).length : 0;
    if (idle && sessionTurns >= chain.lead.maxTurns) {
      leadWanted.push({ task, phase: "wrap", attempt: 1, previous: last!.presetName, agentId: idle.id, turns: sessionTurns });
      continue;
    }
    if (!wantFinal && !wakes(items)) continue;
    const phase: LeadPhase = wantFinal ? "final" : "run";
    const failed = running.filter((r) => phaseOf(r) !== "wrap" && r.outcome === "failed" && (cursor === null || r.startedAt >= cursor));
    if (failed.length >= 2) {
      decision(task, `ведущий эпика дважды не справился (${LEAD_STEP[phase]}) — решает директор: ответь в подзадачах сам или поручи продакту.`, `notify:lead-failed:${task.id}:${cursor ?? "-"}:${phase}`);
      continue;
    }
    const goOn = failed.length === 0 ? idle : undefined;
    leadWanted.push({
      task,
      phase,
      attempt: failed.length + 1,
      previous: failed.at(-1)?.presetName ?? null,
      items,
      agentId: goOn?.id ?? null,
      turns: goOn ? sessionTurns : undefined,
      successor: !goOn && running.length > 0,
    });
  }

  // «Ведущему:» answered (PLG-158): ask-lead goes; a Todo task is carried on by the queue with its
  // resume. A task with no epic of the relay to ask: told once to ask up the ladder instead.
  for (const task of tasks) {
    if (!has(task, "ask-lead") || touched.has(task.id) || !inChain(task) || task.status === "done" || task.status === "canceled") continue;
    const ask = leadAsk(task, leadAgents, askLeadLabel);
    if (ask?.answer) {
      setStatus(task, { remove: ["ask-lead"] });
      journal(`${task.key}: ведущий ответил на «Ведущему:» (комментарий ${ask.answer.id}) — ask-lead снята${task.status === "todo" ? ", продолжение — по очереди в том же рабочем месте" : ""}.`, `ask-lead-answered:${ask.answer.id}`, "status", task.id);
      continue;
    }
    const epic = task.parentId ? byId.get(task.parentId) : undefined;
    if (epic && has(epic, "epic") && inChain(epic)) continue;
    const key = `ask-lead-no-epic:${ask?.question.id ?? task.id}`;
    actions.push({ kind: "comment", taskId: task.id, onceKey: key, body: ASK_LEAD_NO_EPIC });
    const open = s.openRuns.find((r) => r.taskId === task.id && r.agentId && r.role !== "product");
    if (open?.agentId) actions.push({ kind: "send", agentId: open.agentId, text: ASK_LEAD_NO_EPIC, onceKey: `${key}:send`, nudgeTaskId: task.id });
    journal(`${task.key}: «Ведущему:» + ask-lead, а эпика с ведущим нет — сказано спросить по лестнице («Вопрос:»).`, key, "note", task.id);
  }

  // ── An epic In Progress with nothing moving (PLG-154, design §16) ────
  // Moved In Progress by hand (the director on the owner's word, approve taken off), sliced into
  // nothing, or all its sub-tasks closed: no open sub-task, no lead, no agent at work — longer than
  // EPIC_IDLE_MS. The plan approved (planDecision after its last In Review: «Директор: да» without
  // the owner's zone, the owner's answer, «Владелец DD.MM: …») and not sliced since → the relay's
  // hand-over «план одобрен» and the lead slices; else one decision for the director. The feed
  // has a line in both cases. A lead's own end (no plan, two failures) has its notice already.
  const OPEN_SUB = new Set<TaskStatus>(["todo", "in_progress", "in_review", "on_hold"]);
  const wantedLead = new Set(leadWanted.map((w) => w.task.id));
  for (const task of tasks) {
    if (task.status !== "in_progress" || !has(task, "epic") || touched.has(task.id) || !inChain(task) || leadOpen.has(task.id) || wantedLead.has(task.id)) continue;
    if (has(task, "question") || has(task, "owner") || has(task, "waiting") || has(task, "ask-lead")) continue;
    if (s.openRuns.some((r) => r.taskId === task.id)) continue;
    if (task.threads.some((t) => { const a = s.live.get(t.threadId); return a ? WORKING.has(a.status) || a.pendingPermissionIds.length > 0 : false; })) continue;
    // Not the home task: the relay writes its journal there on every pass (PLG-19 has PLG-4, the home).
    const subs = tasks.filter((t) => t.parentId === task.id);
    if (subs.some((t) => OPEN_SUB.has(t.status))) continue;
    const inProgressAt = lastStatusChange(task, "in_progress")?.at ?? task.updatedAt;
    const leads = leadRuns.filter((r) => r.taskId === task.id).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const lastLead = leads.at(-1) ?? null;
    // A lead's turn in this stint that ended without a plan or failed: its own notice said it.
    if (lastLead && (lastLead.endedAt ?? new Date(now).toISOString()) >= inProgressAt && (lastLead.outcome === "failed" || leadRunOf(lastLead)?.phase === "plan")) continue;
    const quietSince = [inProgressAt, lastLead?.endedAt ?? lastLead?.startedAt, ...subs.map((t) => t.updatedAt)].filter((at): at is string => Boolean(at)).sort().at(-1)!;
    if (now - Date.parse(quietSince) < EPIC_IDLE_MS) continue;
    const since = lastStatusChange(task, "in_review")?.at ?? lastStatusChange(task, "todo")?.at ?? task.createdAt;
    const plan = planDecision(config, s.tasks, task, since, label("approve"), isOwnerYes, relayThreads);
    const handedOver = task.comments.some((c) => c.kind === "system" && c.authorName === RELAY_AUTHOR_NAME && c.createdAt >= since && LEAD_APPROVED_LINE.test(c.body));
    // Sliced: sub-tasks made since the plan and closed since (a Backlog one is not the lead's slicing).
    const sliced = subs.some((t) => t.createdAt >= since && (t.status === "done" || t.status === "canceled"));
    const idleFor = `${Math.round((now - Date.parse(quietSince)) / MINUTE)} мин`;
    const stint = `${task.id}:${inProgressAt}:${lastLead?.id ?? "-"}`;
    if (plan.kind === "approved" && !handedOver && !sliced) {
      actions.push({ kind: "comment", taskId: task.id, onceKey: `epic-idle-approved:${task.id}:${since}`, body: `Эстафета: план одобрен (${plan.who}) ${new Date(now).toISOString().slice(0, 10)}${plan.commentId ? `, комментарий ${plan.commentId}` : ""}; эпик стоял In Progress без ведущего и подзадач. Ведущему: строка в журнал решений, режь подзадачи по плану.` });
      journal(`${task.key}: эпик In Progress ${idleFor} без ведущего и открытых подзадач, план одобрен (${plan.who}) — ведущий на нарезку.`, `epic-idle-approved-line:${task.id}:${since}`, "status", task.id);
      // The hand-over comment goes first in this pass's actions, so the lead's run starts after it
      // and the next pass sees this step had its lead.
      leadWanted.push({ task, phase: "slice", attempt: 1, previous: null });
      continue;
    }
    const why =
      plan.kind === "approved"
        ? `план одобрен (${plan.who}) и ${sliced ? "нарезан, все подзадачи закрыты" : "передан ведущему, а подзадач нет"} — посмотри эпик: итог, дорезать или закрыть`
        : `эпик в работе без одобренного плана и без подзадач${plan.kind === "remarks" ? ` — последнее слово по плану — правки (${plan.who})` : ""}. Одобрить: «Директор: да» в эпике (пункты зоны владельца план не держат — ждут его «да» своими подзадачами) или строка «Владелец ДД.ММ: да»; иначе верни эпик в Todo`;
    journal(`${task.key}: эпик In Progress ${idleFor} без ведущего и открытых подзадач — ${plan.kind !== "approved" ? "одобренного плана не видно" : sliced ? "план одобрен и нарезан, подзадачи закрыты" : "план одобрен и передан ведущему, подзадач нет"}; директору.`, `epic-idle:${stint}`, "note", task.id);
    decision(task, `${why}.`, `notify:epic-idle:${stint}`);
  }

  // ── Owner's decision carried out (PLG-39) ────────────────────────────
  // The task waited on the owner (On Hold), he answered, then an agent did the work and moved it
  // to In Review: the owner has nothing left to decide there, it goes to the ordinary check.
  // The labels of waiting (approve, question) would hide it from the reviewer for good.
  // An agent that needs the owner again puts the task On Hold (relay-executor), not In Review.
  for (const task of tasks) {
    if (task.status !== "in_review" || touched.has(task.id) || awaitingOwner.has(task.id) || !inChain(task) || has(task, "epic")) continue;
    if (!has(task, "approve") && !has(task, "question")) continue;
    const changes = statusChanges(task);
    const [held, review] = changes.slice(-2);
    if (!held || !review || held.status !== "on_hold" || review.status !== "in_review" || !review.author.startsWith("agent")) continue;
    const answer = upperAnswers(config, s.tasks, task, held.at, "answer").filter((a) => a.comment.createdAt < review.at).at(-1);
    if (!answer) continue;
    const waiting = (["approve", "question"] as const).filter((key) => has(task, key));
    setStatus(task, { remove: [...waiting] });
    journal(
      `${task.key}: ответ владельца выполнен, задача на обычную проверку — сняты метки ${waiting.join(", ")}.`,
      `owner-decision-done:${task.id}:${review.at}`,
      "status",
      task.id,
    );
  }

  // ── Archive a finished card's workspace (owner: archive what is no longer needed) ──
  // Only cards the relay worked on; old leftovers are the one-time clean-up of §17.
  for (const task of tasks) {
    if (task.status !== "done" && task.status !== "canceled") continue;
    if ((s.taskRuns.get(task.id) ?? []).length === 0 || s.openRuns.some((r) => r.taskId === task.id)) continue;
    const workspaceIds = [...new Set(task.threads.map((t) => t.workspaceId).filter((id): id is string => Boolean(id)))];
    if (workspaceIds.length === 0) continue;
    actions.push({ kind: "archiveCard", taskId: task.id, workspaceIds, agentIds: task.threads.map((t) => t.threadId) });
  }

  // The home task is a service task in Backlog (§10, §10.1): upstream does not nudge
  // it, list it in Needs you or autostart it; On Hold is only for waiting on people.
  if (!["backlog", "done", "canceled"].includes(home.status)) {
    setStatus(home, { status: "backlog" });
    journal(`Задача-дом ${home.key} переведена в Backlog: она служебная.`, `home-backlog:${chain.id}:${home.updatedAt}`, "status", home.id);
  }

  // ── Who is at work ───────────────────────────────────────────────────
  const foreignWriters = new Map<string, number>();
  const launchedWriters = new Map<string, number>();
  // Executors and reviewers this pass started, per project: from the moment it is decided a launch
  // takes a place of the project's own limit (PLG-94).
  const launchedIn = new Map<string, number>();
  const relayAgents = new Set(s.openRuns.map((r) => r.agentId).filter(Boolean));
  const counted = new Set<string>();
  // Continuations the relay's own runs account for (PLG-94): not taken for an agent's started by hand.
  const ofRuns = new Set([...[...carriedOn, ...strays].map((c) => c.agent.id), ...[...carriedOther, ...straysOther].map((a) => a.id)]);
  const atWorkOn = (task: TaskView) => {
    chainWorking += 1;
    busy.add(task.id);
    // Someone at work outside review may be writing in the project's folder.
    if (task.status !== "in_review") foreignWriters.set(task.prefix.toUpperCase(), (foreignWriters.get(task.prefix.toUpperCase()) ?? 0) + 1);
  };
  for (const task of tasks) {
    if (task.status === "done" || task.status === "canceled") continue;
    for (const thread of task.threads) {
      const agent = s.live.get(thread.threadId);
      // A continuation the relay's runs account for (PLG-136 check): attached to the card already, it is
      // still its run's — a slot of its role or an executor's, counted once below, not a manual agent.
      if (agent && !relayAgents.has(agent.id) && !ofRuns.has(agent.id) && !counted.has(agent.id) && isAtWork(agent)) {
        counted.add(agent.id);
        atWorkOn(task);
        // A blocked task started by hand: not stopped, only noted (§13).
        if (blockedInTodo(task) || (task.status === "in_progress" && (has(task, "waiting") || openBlockers(task).length > 0))) {
          const keys = openBlockers(task).map((b) => b.key);
          journal(`${task.key} запущена вручную, хотя ждёт ${keys.length > 0 ? keys.join(", ") : "другую задачу"}.`, `manual-blocked:${task.id}:${agent.id}`, "note", task.id);
        }
      }
      // An agent of the card the relay did not start (by hand, the Telegram bridge on the owner's
      // answer) that ZeroSub carried on (PLG-95): the continuation is that agent's work on the task —
      // a slot, the task busy, a writer of the project's folder, a place of the project's limit. It
      // becomes a session of the card, so the next passes count it like the agent it carries on.
      // A session of a relay run is its run's (PLG-94), wherever it is attached.
      if (runAgents.has(thread.threadId)) continue;
      for (const next of continuationsOf(s.live, thread.threadId)) {
        if (!isAtWork(next) || counted.has(next.id) || relayAgents.has(next.id) || runAgents.has(next.id) || ofRuns.has(next.id)) continue;
        if (task.threads.some((t) => t.threadId === next.id)) continue; // attached: counted as a session of the card
        counted.add(next.id);
        atWorkOn(task);
        touched.add(task.id);
        actions.push({ kind: "attachContinuation", taskId: task.id, agentId: next.id, ofAgentId: thread.threadId });
        journal(
          `${task.key}: продолжение сбойной сессии — ${agentLabel(next)} продолжает агента ${thread.threadId}, запущенного не эстафетой; считаю работой по задаче, второго исполнителя нет.`,
          `manual-continuation:${next.id}`,
          "note",
          task.id,
        );
      }
    }
  }
  // ZeroSub continuations (PLG-94): one that gets its run in this pass, or one beside a later run.
  // Like any agent at work on the task they take a slot, keep the task busy and may write in its folder.
  for (const { task, agent } of [...carriedOn, ...strays]) {
    if (!isAtWork(agent) || task.status === "done" || task.status === "canceled") continue;
    counted.add(agent.id);
    chainWorking += 1;
    busy.add(task.id);
    if (task.status !== "in_review") foreignWriters.set(task.prefix.toUpperCase(), (foreignWriters.get(task.prefix.toUpperCase()) ?? 0) + 1);
  }
  // A continuation of a product, a lead, the director or the handoff at work beside a run of its role
  // (PLG-136): one more agent on the board, though not an executor's slot.
  const strayTurns = straysOther.filter(isAtWork).length;
  const boardWorking = () => s.boardWorkingElsewhere + chainWorking + (handoffOpen ? 1 : 0) + productOpen.size + urgentOpen.size + leadOpen.size + strayTurns;

  // A launch held because its provider is out and the role has no other provider's preset (PLG-80):
  // said once a day per task (or role), the launch waits.
  const held = (choice: { hold?: string; presetName: string }, what: string, key: string, taskId?: string): boolean => {
    if (!choice.hold) return false;
    journal(`${what}: ждёт — «${choice.presetName}»: ${choice.hold}.`, `provider-hold:${key}:${today}`, "pause", taskId);
    return true;
  };

  // ── Urgent launches (PLG-57): first, outside work hours, up to maxAgents + urgentExtra ──
  let launched = 0;
  const blocked = new Set<"paused" | "hours" | "launches" | "maxAgents">();
  for (const want of urgentWanted) {
    const choice = choosePreset({ role: want.stage, prefix: want.task.prefix, attempt: want.attempt, previous: want.previous }, chooseCtx);
    if (typeof choice === "string") {
      urgentStuck(want.task, want.stage, want.stage === "director" ? "нет заготовки директора" : "нет заготовки продакта", want.since);
      continue;
    }
    if (held(choice, `${want.task.key} (срочное)`, `urgent:${want.task.id}:${want.stage}`, want.task.id)) {
      urgentStuck(want.task, want.stage, choice.hold!, want.since);
      continue;
    }
    let stop: string | null = null;
    if (paused) {
      blocked.add("paused");
      stop = "эстафета на паузе";
    } else if (launchesLeft <= 0) {
      blocked.add("launches");
      stop = "запуски на сегодня кончились";
    } else if (boardWorking() >= config.maxAgents + config.urgentExtra) {
      blocked.add("maxAgents");
      stop = `заняты все ${config.maxAgents + config.urgentExtra} мест`;
    }
    if (stop) {
      urgentStuck(want.task, want.stage, stop, want.since);
      continue;
    }
    launchesLeft -= 1;
    launched += 1;
    urgentOpen.add(`new:${want.task.id}:${want.stage}`);
    if (want.stage === "director") directorOpen.add(`new:${want.task.id}:director`);
    launchedOn(choice);
    actions.push({ kind: "launchUrgent", stage: want.stage, taskId: want.task.id, prefix: want.task.prefix.toUpperCase(), presetName: choice.presetName, why: `${want.why}; ${choice.why}`, attempt: want.attempt });
  }

  // ── Acceptance → the director at once (PLG-300, owner 01.01.2027) ───
  // The reviewer's verdict «приёмка владельца», an epic plan for approval, the lead's «Вопрос: директору —
  // приёмка эпика» + question: the director starts at once as on an urgent case (presets.director in
  // directorDirectory, directorFallback after a failure), not on its pass by the schedule — the owner's
  // acceptance goes to him at once. One launch per case; a second failure — an error in the feed, the
  // case waits for the director's pass (its notice is in the inbox). The relay's director at work
  // (urgent or another acceptance) — no second one: the case takes the next launch after its turn.
  // A «Директор: …» or the owner's answer after the case: it is in hand, nobody is started.
  for (const c of approveCases.values()) {
    const { task, caseKey, since } = c;
    if (["done", "canceled"].includes(task.status) || !inChain(task)) continue;
    if (ladderAnswers(task, since, config.ladder.accept).length > 0 || ladderHandoffs(task, since, config.ladder.accept).length > 0 || ownerAnswers(s.tasks, task, since).length > 0) continue;
    const tried = recentRuns.filter((r) => {
      const of = approveRunOf(r);
      return of !== null && of.taskId === task.id && of.caseKey === caseKey;
    });
    // At work, ended in this pass (read on the next one), done, or carried on by ZeroSub.
    if (tried.some((r) => r.outcome !== "failed") || carriedTurns.has(`approve:${task.id}:${caseKey}`)) continue;
    const stuck = (why: string) =>
      journal(`Приёмка ${task.key}: директор не запущен — ${why}; приёмка ждёт прохода директора по расписанию (уведомление ему ушло).`, `approve-stuck:${task.id}:${caseKey}`, "error", task.id);
    if (tried.length >= 2) {
      stuck("директор дважды не справился");
      continue;
    }
    if (!chain.director) {
      journal(`Приёмка ${task.key}: директора в эстафете нет (presets.director) — приёмка ждёт его прохода по расписанию.`, `approve-no-director:${task.id}:${caseKey}`, "note", task.id);
      continue;
    }
    if (directorOpen.size > 0) {
      journal(`Приёмка ${task.key}: директор эстафеты уже работает — второго не запускаю, приёмку запущу после конца его хода.`, `approve-wait:${task.id}:${caseKey}`, "note", task.id);
      continue;
    }
    const choice = choosePreset({ role: "director", prefix: task.prefix, attempt: tried.length + 1, previous: tried.at(-1)?.presetName ?? null }, chooseCtx);
    if (typeof choice === "string") {
      stuck("нет заготовки директора");
      continue;
    }
    if (held(choice, `Приёмка ${task.key}`, `approve:${task.id}`, task.id)) continue;
    let stop: string | null = null;
    if (paused) {
      blocked.add("paused");
      stop = "эстафета на паузе";
    } else if (launchesLeft <= 0) {
      blocked.add("launches");
      stop = "запуски на сегодня кончились";
    } else if (boardWorking() >= config.maxAgents + config.urgentExtra) {
      blocked.add("maxAgents");
      stop = `заняты все ${config.maxAgents + config.urgentExtra} мест`;
    }
    if (stop) {
      journal(`Приёмка ${task.key}: директор пока не запущен — ${stop}; запущу, когда будет можно.`, `approve-hold:${task.id}:${caseKey}:${stop}`, "pause", task.id);
      continue;
    }
    launchesLeft -= 1;
    launched += 1;
    urgentOpen.add(`new-approve:${task.id}`);
    directorOpen.add(`new-approve:${task.id}`);
    launchedOn(choice);
    actions.push({
      kind: "launchApprove",
      taskId: task.id,
      prefix: task.prefix.toUpperCase(),
      presetName: choice.presetName,
      caseKey,
      what: c.what,
      detail: c.detail,
      why: choice.why,
      attempt: tried.length + 1,
      onceKey: `approve-launch:${task.id}:${caseKey}:${tried.length + 1}`,
    });
  }

  // ── Handoff ──────────────────────────────────────────────────────────
  const hours = inWorkHours(now, chain.workHours, tz);
  // A retry of a handoff woken by the plan or by owner replies still carries them (PLG-70, PLG-137):
  // the first launch moved planMtimeSeen and ownerSeen.
  const retryWake = handoffRunOf(handoffRetryOf);
  const planChanged = (chain.planFile !== null && s.planMtime !== null && s.planMtime !== s.state.planMtimeSeen) || retryWake.planChanged;
  // Refill only when the handoff can see something new since it last refilled what it could (PLG-66):
  // its own choice leaving Todo, or any task leaving Backlog and Todo, is not new.
  const seen = readBaseline(refillSeen);
  const seenBoard = new Set(seen?.board ?? []);
  const boardNew = seen === null || seen.min !== chain.todoMin || openNow.some((e) => !seenBoard.has(e));
  const refillNeeded = refillWanted && (seen === null ? refillSeen !== legacyFingerprint : boardNew || !seen.short);
  const inbox = untriagedInbox(s).filter((t) => !triagedNow.has(t.id));
  // Owner replies (§10.3): a new owner comment on a task that waits on the owner, or in the home task.
  const freshReplies = ownerReplies(s, has);
  const carriedReplies = retryWake.ownerReplies.flatMap((id) => {
    if (freshReplies.some((r) => r.comment.id === id)) return [];
    const host = s.tasks.find((t) => t.status !== "done" && t.status !== "canceled" && t.comments.some((c) => c.id === id));
    const comment = host?.comments.find((c) => c.id === id);
    return comment ? [comment] : [];
  });
  const replies = [...carriedReplies, ...freshReplies.map((r) => r.comment)];
  if (s.state.ownerSeen === null) actions.push({ kind: "chainState", patch: { ownerSeen: new Date(now).toISOString() } });
  // Every handoff counts against launchesPerDay and the provider's quota (PLG-30): reports and
  // refill wake it only when its answer can change what runs next.
  // The last choice still waits in Todo (a slot or the shared folder is taken): a new handoff
  // would name it again. Reports wait for the next handoff unless one suggests another ready task.
  // A choice the queue will not start today (runsPerTaskPerDay, two failures) waits for nothing:
  // it holds back neither reports nor refill.
  const launchable = (task: TaskView) => inChain(task) && isReadyTodo(task) && !busy.has(task.id) && executorDayLimit(s, task.id) === null;
  const pendingFirst = (() => {
    const first = firstTaskId ? byId.get(firstTaskId) : undefined;
    return first && launchable(first) && !touched.has(first.id) ? first : null;
  })();
  const suggestsOther = (report: RelayRun) => {
    const key = report.suggestion?.trim().split(/\s+/)[0]?.toUpperCase();
    const suggested = key ? byKey.get(key) : undefined;
    return Boolean(suggested && suggested.id !== pendingFirst?.id && launchable(suggested));
  };
  // The last handoff found no work and Backlog and Todo have not changed since (PLG-66): a report
  // alone would get «Первой: нет» again, unless it suggests a ready task.
  const noWorkHeld = s.unhandedReports.length > 0 && !pendingFirst && seen?.noWork === true && !boardNew && !s.unhandedReports.some(suggestsOther);
  const reportsNeed = s.unhandedReports.length > 0 && (!pendingFirst || s.unhandedReports.some(suggestsOther)) && !noWorkHeld;
  if (noWorkHeld) {
    const keys = s.unhandedReports.map((r) => byId.get(r.taskId)?.key ?? r.taskId);
    journal(
      `Передающий не нужен: в прошлый раз работы не нашёл, Backlog и Todo с тех пор не менялись. Отчёты ${keys.join(", ")} прочитает следующий.`,
      `handoff-nowork:${s.unhandedReports.map((r) => r.id).join(",")}`,
      "note",
      home.id,
    );
  } else if (s.unhandedReports.length > 0 && !reportsNeed) {
    const keys = s.unhandedReports.map((r) => byId.get(r.taskId)?.key ?? r.taskId);
    journal(
      `Передающий не нужен: его выбор ${pendingFirst!.key} ещё ждёт запуска. Отчёты ${keys.join(", ")} прочитает следующий.`,
      `handoff-held:${pendingFirst!.id}:${s.unhandedReports.map((r) => r.id).join(",")}`,
      "note",
      pendingFirst!.id,
    );
  }
  // Refill alone: an executor at work brings the handoff with its report (refill goes along),
  // a waiting choice means the queue has work; otherwise not more often than refillEveryMinutes.
  // An empty Todo is refilled at once.
  const executorAtWork = s.openRuns.some((r) => r.role === "executor");
  const lastHandoffAt = [...(s.taskRuns.get(home.id) ?? []), ...s.openRuns]
    .filter((r) => r.role === "handoff")
    .reduce((latest, r) => Math.max(latest, Date.parse(r.startedAt)), 0);
  const refillAlone =
    refillNeeded && (readyTodo === 0 || (!pendingFirst && !executorAtWork && now - lastHandoffAt >= chain.refillEveryMinutes * MINUTE));
  const handoffNeeded = reportsNeed || planChanged || refillAlone || handoffRetryOf !== null || inbox.length > 0 || replies.length > 0;
  const handoffRetry = handoffRetryOf;
  const handoffChoice = handoffNeeded && !handoffOpen ? choose(handoffRetry ? { role: "handoff", attempt: 2, previous: handoffRetry.presetName } : { role: "handoff", attempt: 1 })! : null;
  if (handoffNeeded && !handoffOpen) {
    if (paused) blocked.add("paused");
    else if (!hours) blocked.add("hours");
    else if (launchesLeft <= 0) blocked.add("launches");
    else if (boardWorking() >= config.maxAgents) blocked.add("maxAgents");
    else if (held(handoffChoice!, "Передающий", "handoff")) {
      // waits for its provider
    } else {
      launchesLeft -= 1;
      launched += 1;
      handoffOpen = true;
      const retry = handoffRetry;
      const choice = handoffChoice!;
      launchedOn(choice);
      actions.push({
        kind: "launchHandoff",
        presetName: choice.presetName,
        why: choice.why,
        attempt: retry ? 2 : 1,
        reportRunIds: s.unhandedReports.map((r) => r.id),
        planMtime: s.planMtime,
        refill: refillAsk(),
        ...(planChanged ? { planChanged: true } : {}),
        ...(inbox.length > 0 ? { inbox: inbox.map((t) => t.id) } : {}),
        ...(replies.length > 0 ? { ownerReplies: replies.map((c) => c.id) } : {}),
        ...(freshReplies.length > 0 ? { ownerSeen: freshReplies.map((r) => r.comment.createdAt).sort().at(-1)! } : {}),
        ...(retry ? { retryOfRunId: retry.id } : {}),
      });
    }
  }

  // ── Product launches (PLG-49): not an executor's slot, counted in launchesPerDay and maxAgents ──
  for (const [prefix, list] of productQuestions) {
    if (productOpen.has(prefix) || productStray.has(prefix)) continue;
    const failedBefore = productRuns.filter((r) => r.outcome === "failed" && list.some((t) => givenTo(r, prefix, t.id) && r.startedAt >= askedOf.get(t.id)!.comment.createdAt));
    const attempt = failedBefore.length > 0 ? 2 : 1;
    const choice = choosePreset({ role: "product", prefix, attempt, previous: failedBefore.at(-1)?.presetName ?? null }, chooseCtx);
    if (typeof choice === "string") {
      journal(`${prefix}: нет заготовки продакта (presets.product) — вопросы идут директору.`, `noproduct:${prefix}:${today}`, "error");
      for (const task of list) decision(task, `вопрос — продакта нет, решает директор: ${short(questionText(askedOf.get(task.id)!))}`, `notify:question:${askedOf.get(task.id)!.comment.id}`);
      continue;
    }
    if (paused) blocked.add("paused");
    else if (!hours) blocked.add("hours");
    else if (launchesLeft <= 0) blocked.add("launches");
    else if (boardWorking() >= config.maxAgents) blocked.add("maxAgents");
    else if (held(choice, `Продакт ${prefix}`, `product:${prefix}`)) {
      // waits for its provider
    } else {
      launchesLeft -= 1;
      launched += 1;
      productOpen.add(prefix);
      launchedOn(choice);
      actions.push({ kind: "launchProduct", prefix, presetName: choice.presetName, why: choice.why, attempt, taskIds: list.map((t) => t.id) });
    }
  }

  // ── Lead launches (PLG-85): like the product's — not an executor's slot, counted in launchesPerDay and maxAgents ──
  // Higher priority first, then the board's order.
  leadWanted.sort((a, b) => priorityRank(a.task.priority) - priorityRank(b.task.priority) || a.task.position - b.task.position);
  for (const want of leadWanted) {
    const { task, phase } = want;
    const prefix = task.prefix.toUpperCase();
    const running = { items: want.items, successor: want.successor, maxTurns: chain.lead.maxTurns };
    if (want.agentId) {
      // The session of the last turn goes on (PLG-158): no preset to choose, the same limits.
      if (paused) blocked.add("paused");
      else if (!hours) blocked.add("hours");
      else if (launchesLeft <= 0) blocked.add("launches");
      else if (boardWorking() >= config.maxAgents) blocked.add("maxAgents");
      else {
        launchesLeft -= 1;
        launched += 1;
        leadOpen.add(task.id);
        actions.push({ kind: "launchLead", taskId: task.id, prefix, phase, presetName: want.previous ?? "", why: "та же сессия ведущего", attempt: want.attempt, agentId: want.agentId, turns: want.turns, ...running });
      }
      continue;
    }
    const choice = choosePreset({ role: "product", prefix, attempt: want.attempt, previous: want.previous }, chooseCtx);
    if (typeof choice === "string") {
      journal(`${task.key}: эпику нужен ведущий, а заготовки продакта нет (presets.product).`, `nolead:${task.id}:${today}`, "error", task.id);
      decision(task, `эпику нужен ведущий, а продакта нет (presets.product) — решает директор.`, `notify:nolead:${task.id}:${today}`);
      continue;
    }
    if (paused) blocked.add("paused");
    else if (!hours) blocked.add("hours");
    else if (launchesLeft <= 0) blocked.add("launches");
    else if (boardWorking() >= config.maxAgents) blocked.add("maxAgents");
    else if (held(choice, `Ведущий эпика ${task.key}`, `lead:${task.id}`, task.id)) {
      // waits for its provider
    } else {
      launchesLeft -= 1;
      launched += 1;
      leadOpen.add(task.id);
      launchedOn(choice);
      actions.push({ kind: "launchLead", taskId: task.id, prefix, phase, presetName: choice.presetName, why: choice.why, attempt: want.attempt, ...(want.items ? running : {}) });
    }
  }

  // ── Queue ────────────────────────────────────────────────────────────
  // Tasks the queue will not start today (runsPerTaskPerDay, two failures): one event per task
  // and day with the reason (PLG-37), and the sleep line names them.
  const deferred: DeferredItem[] = [];
  const queue = buildQueue(s, { exclude: new Set([...busy, ...touched]), awaitingOwner, deferred }).filter((item) => {
    if (item.kind !== "reviewer" || failedChecks(item.task).length + (failedNow.has(item.task.id) ? 1 : 0) < 2) return true;
    // Two failed checks today: not the owner's acceptance; the check is tried again tomorrow.
    deferred.push({ task: item.task, kind: "reviewer", reason: "проверка дважды не удалась" });
    journal(`${item.task.key}: проверка дважды не удалась, снова — завтра.`, `review-twice:${item.task.id}:${today}`, "error", item.task.id);
    digest(item.task.key, `${item.task.key} «${item.task.title}»: агентская проверка дважды не удалась, повтор завтра.`, `notify:review-twice:${item.task.id}:${today}`);
    return false;
  });
  for (const item of deferred) {
    if (item.reason === "проверка дважды не удалась") continue; // its own event above
    const what = item.kind === "reviewer" ? "проверка отложена до завтра" : "запуск исполнителя отложен до завтра";
    journal(`${item.task.key}: ${what} — ${item.reason}.`, `day-limit:${item.task.id}:${today}`, "pause", item.task.id);
  }
  let firstConsumed = false;
  for (const item of queue) {
    if (paused) {
      blocked.add("paused");
      break;
    }
    const urgent = item.group === 1;
    if (item.kind === "executor" && handoffOpen && !urgent) continue;
    if (!hours && !urgent) {
      blocked.add("hours");
      continue;
    }
    if (launchesLeft <= 0) {
      blocked.add("launches");
      break;
    }
    const extra = urgent ? config.urgentExtra : 0;
    if (chainWorking >= chain.concurrency + extra) continue;
    if (boardWorking() >= config.maxAgents + extra) {
      blocked.add("maxAgents");
      continue;
    }
    // A project with a limit of its own (relay.json projectLimits, PLG-94): at most so many at work
    // there at once, whatever the preset — its dev server, emulator and test runs are one set.
    const prefix = item.task.prefix.toUpperCase();
    const cap = projectLimit(chain, prefix);
    if (cap !== null && atWorkIn(prefix) >= cap) {
      holdNote(item.task, "project-limit", `${prefix}: ${item.task.key} ждёт — лимит проекта, занято ${atWorkIn(prefix)} из ${cap}.`);
      continue;
    }
    const failed = item.kind === "reviewer" ? failedReviews(item.task) : [];
    const retry = item.kind === "executor" && item.resume?.reason === "retry";
    const attempt = item.kind === "reviewer" ? failed.length + 1 : retry ? 2 : 1;
    const choice = choosePreset(
      item.kind === "reviewer"
        ? { role: "reviewer", prefix: item.task.prefix, attempt, previous: failed.at(-1)?.presetName ?? null, previousError: failed.at(-1)?.detail ?? null, avoidProvider: executorProviderFor(item.task), ...(chain.costlyReview ? { costly: costlyReason(item.task, chain.costlyReview) } : {}) }
        : { role: "executor", prefix: item.task.prefix, attempt },
      chooseCtx,
    );
    if (choice === "no-project") {
      journal(`${item.task.key}: нет заготовки исполнителя для проекта ${item.task.prefix}.`, `nopreset:${item.task.id}:${today}`, "error", item.task.id);
      continue;
    }
    if (choice === "no-product" || choice === "no-director") continue; // not asked here
    if (choice === "no-reviewer") {
      journal(`${item.task.key}: у проекта ${item.task.prefix} нет заготовки проверяющего — проверка не запущена.`, `noreviewer:${item.task.id}:${today}`, "error", item.task.id);
      digest(item.task.key, `у проекта ${item.task.prefix} нет заготовки проверяющего, ${item.task.key} ждёт проверки.`, `notify:noreviewer:${item.task.prefix}:${today}`);
      continue;
    }
    if (held(choice, `${item.task.key} (${item.kind === "reviewer" ? "проверка" : "исполнитель"})`, `${item.kind}:${item.task.id}`, item.task.id)) continue;
    // A project without worktrees works in one shared folder: one executor at a time there.
    if (item.kind === "executor" && !isWorktree(choice.presetName)) {
      if (writersAt(prefix) > 0) {
        journal(`${prefix}: работа в общей папке проекта, ${item.task.key} ждёт, пока закончит другой исполнитель.`, `shared-folder:${prefix}:${today}`, "note", item.task.id);
        continue;
      }
      launchedWriters.set(prefix, (launchedWriters.get(prefix) ?? 0) + 1);
    }
    if (item.kind === "reviewer") {
      actions.push({ kind: "launchReviewer", taskId: item.task.id, presetName: choice.presetName, why: choice.why, attempt, round: reviewRound(item.task.id), executorWorkspaceId: executorWorkspace(item.task.id), reportCommentId: executorReport(item.task.id) });
    } else {
      actions.push({
        kind: "launchExecutor",
        taskId: item.task.id,
        presetName: choice.presetName,
        why: choice.why,
        attempt,
        reason: retry ? "retry" : item.resume ? "resume" : "queue",
        retryError: retry ? item.resume!.note : null,
        resume: item.resume,
        urgent,
      });
      if (item.task.id === firstTaskId) firstConsumed = true;
    }
    launchedOn(choice);
    launchesLeft -= 1;
    launched += 1;
    chainWorking += 1;
    launchedIn.set(prefix, (launchedIn.get(prefix) ?? 0) + 1);
  }
  if (firstConsumed) actions.push({ kind: "chainState", patch: { firstTaskId: null } });

  function isWorktree(presetName: string): boolean {
    return presetFor(presetName)?.environmentKind === "new-worktree";
  }

  // The relay's runs of a project still at work: open and not closed in this pass.
  function openRunsIn(prefix: string, role: "executor" | "reviewer"): number {
    return s.openRuns.filter((r) => r.role === role && !closed.has(r.id) && byId.get(r.taskId)?.prefix.toUpperCase() === prefix).length;
  }

  // Executors whose run closed with their report in this pass: the task is In Review, and its check
  // takes the project's place on the next pass — before a new executor of the project (§13: finish
  // what is started first). Without this the next executor took the place in the pass of the report,
  // and the check waited for it.
  function justReported(prefix: string): number {
    return s.openRuns.filter((r) => {
      const task = byId.get(r.taskId);
      return r.role === "executor" && closed.has(r.id) && task?.status === "in_review" && task.prefix.toUpperCase() === prefix;
    }).length;
  }

  // Who may be writing in a project's shared folder now: the relay's executors at work, agents started
  // by hand on its tasks and ZeroSub continuations.
  function writersAt(prefix: string): number {
    return openRunsIn(prefix, "executor") + (foreignWriters.get(prefix) ?? 0) + (launchedWriters.get(prefix) ?? 0);
  }

  // Who is at work in a project now, for its own limit (relay.json projectLimits): writers, the
  // relay's reviewers (their check runs the same build and tests), and this pass's launches.
  function atWorkIn(prefix: string): number {
    return writersAt(prefix) + openRunsIn(prefix, "reviewer") + justReported(prefix) + (launchedIn.get(prefix) ?? 0);
  }

  function executorProviderFor(task: TaskView): string | null {
    const run = allRuns(task.id).filter((r) => r.role === "executor").at(-1);
    if (run?.provider) return run.provider;
    const thread = task.threads.filter((t) => t.presetName).at(-1);
    return (thread?.presetName && presetFor(thread.presetName)?.providerId) || null;
  }

  // ── Pause notices and sleep ──────────────────────────────────────────
  if (paused) {
    for (let i = actions.length - 1; i >= 0; i -= 1) if (actions[i]!.kind === "send") actions.splice(i, 1);
    // The button and the CLI write their own event; the file default is noted here once a day.
    if (s.state.paused === null) journal("Пауза (paused в relay.json): новые запуски не начинаются, работающие доделывают ход.", `paused:${chain.id}:${today}`, "pause");
  }
  if (blocked.has("hours")) journal("Пауза: нерабочие часы.", `pause:hours:${chain.id}:${today}`, "pause");
  if (blocked.has("launches")) {
    // PLG-215: the line says what the limit counts and when launches go on; the key carries the
    // limit, so a limit raised the same day and used up again is in the feed once more.
    journal(launchesPauseText(s, chain.limits.launchesPerDay - launchesLeft), `pause:launches:${chain.id}:${today}:${chain.limits.launchesPerDay}`, "pause");
  }
  if (blocked.has("maxAgents")) {
    journal(`Пауза: на доске уже ${config.maxAgents} агентов (maxAgents).`, `pause:max:${chain.id}:${today}`, "pause");
  }
  const openLeft = s.openRuns.some((r) => !closed.has(r.id));
  // Sleep only in a quiet pass: a run closed or a status set now may bring work on the next one.
  const idle = !paused && !openLeft && closed.size === 0 && touched.size === 0 && launched === 0 && queue.length === 0 && !handoffNeeded && chainWorking === 0 && !handoffOpen;
  if (idle && !s.state.asleepSince) {
    const at = new Date(now).toISOString();
    actions.push({ kind: "chainState", patch: { asleepSince: at } });
    const waiting = [...new Set(deferred.map((d) => d.task.key))];
    journal(
      waiting.length > 0 ? `Сон: работы нет до завтра — ${waiting.join(", ")} ждут дневного лимита.` : "Сон: работы нет.",
      undefined,
      "sleep",
    );
  } else if (!paused && !idle && s.state.asleepSince && (launched > 0 || queue.length > 0 || handoffNeeded)) {
    actions.push({ kind: "chainState", patch: { asleepSince: null } });
    journal("Цепочка проснулась: есть работа.", undefined, "sleep");
  }
  const asleep = paused ? Boolean(s.state.asleepSince) : idle || (Boolean(s.state.asleepSince) && launched === 0 && queue.length === 0 && !handoffNeeded);
  actions.push({
    kind: "summary",
    paused,
    asleep,
    working: chainWorking + (handoffOpen ? 1 : 0),
    queued: queue.length,
    blocked: [...blocked],
  });
  return actions;
}

// Todo that waits for another task (§15) or must be rethought before it runs: the `waiting` label
// (a text wait or a wait until a time, §15a), `rethink`, or open blocked-by rows (task_blocks, PLG-157)
// — those keep it off the queue even with the label taken off by hand. `ask-lead` in Todo (PLG-158): the
// executor stopped waiting for its lead's answer; the answer takes the label off and the queue carries it on.
function isBlocked(task: TaskView, has: (task: TaskView, key: LabelKey) => boolean): boolean {
  return task.status === "todo" && (has(task, "waiting") || has(task, "rethink") || has(task, "ask-lead") || (task.blocks?.open.length ?? 0) > 0);
}

// Todo sub-tasks with an item of the owner's zone (PLG-153): the line «Зона владельца: п. N — …» and
// the owner's answer in them (ladder.ts ownerZoneHold). Sessions of the relay's own runs are no record
// of his word.
function ownerZoneHolds(s: ChainSnapshot): Map<string, OwnerZoneHold> {
  const runs = [...[...s.taskRuns.values()].flat(), ...s.openRuns];
  const relayThreads = new Set(runs.map((r) => r.agentId).filter((id): id is string => Boolean(id)));
  const out = new Map<string, OwnerZoneHold>();
  for (const task of s.tasks) {
    if (task.status !== "todo") continue;
    const hold = ownerZoneHold(s.tasks, task, isOwnerYes, relayThreads);
    if (hold) out.set(task.id, hold);
  }
  return out;
}

// A task whose wait for other tasks ended (all Done, or taken off by hand) after its last executor
// started (PLG-157): first among ordinary tasks, with the continuations (§13 group 3). Its time, or null.
function unblockedAt(s: ChainSnapshot, task: TaskView): string | null {
  const b = task.blocks;
  if (!b || b.open.length > 0 || !b.resolvedAt || (b.lastResolution !== "done" && b.lastResolution !== "unblocked")) return null;
  const since = b.resolvedAt;
  const ran = [...(s.taskRuns.get(task.id) ?? []), ...s.openRuns.filter((r) => r.taskId === task.id)].some((r) => r.role === "executor" && r.startedAt >= since);
  return ran ? null : since;
}

// New owner comments the handoff has not seen: on the home task and on tasks that wait on the
// owner (On Hold, question, owner) with nobody of the relay at work on them. In Review + approve
// is the owner's acceptance, read by the code itself.
function ownerReplies(s: ChainSnapshot, has: (task: TaskView, key: LabelKey) => boolean): { task: TaskView; comment: CommentView }[] {
  const since = s.state.ownerSeen;
  if (since === null) return [];
  const out: { task: TaskView; comment: CommentView }[] = [];
  for (const task of s.tasks) {
    if (task.status === "done" || task.status === "canceled") continue;
    const waits = task.id === s.home?.id || task.status === "on_hold" || has(task, "question") || has(task, "owner");
    if (!waits || (task.status === "in_review" && has(task, "approve"))) continue;
    if (s.openRuns.some((r) => r.taskId === task.id && r.role !== "handoff")) continue;
    for (const { comment } of ownerAnswers(s.tasks, task, since)) out.push({ task, comment });
  }
  return out;
}

// Todo cards of the inbox project the handoff has not sorted yet.
function untriagedInbox(s: ChainSnapshot): TaskView[] {
  const inbox = s.chain.inbox?.toUpperCase();
  if (!inbox) return [];
  return s.tasks.filter((t) => t.prefix.toUpperCase() === inbox && t.status === "todo" && t.id !== s.home?.id && !s.inboxTriaged.has(t.id));
}

export interface DeferredItem {
  task: TaskView;
  kind: "executor" | "reviewer";
  reason: string;
}

/**
 * A run that was no work on its task (PLG-37): the provider refused for its usage limit, or the
 * launch itself failed. It does not count against runsPerTaskPerDay. The two-failures rules see a
 * launch error, not a refusal (PLG-80): a refused provider is kept off by the choice (provider-limit.ts,
 * choose.ts hold), so a task is not retried without end.
 */
export function wasNoWork(run: RelayRun): boolean {
  if (isLimitRefusal(run)) return true;
  // Closed with the daemon (PLG-140) or its process did not start (PLG-246, restart.ts): cut off, not done.
  if (isCutOff(run)) return true;
  return run.outcome === "failed" && (run.detail ?? "").startsWith("запуск не удался");
}

// Runs of a role on a task today that count against runsPerTaskPerDay.
function dayRuns(s: ChainSnapshot, taskId: string, role: "executor" | "reviewer"): RelayRun[] {
  const tz = chainTimeZone(s.chain);
  const today = dayKey(s.now, tz);
  return s.runsToday.filter((r) => r.taskId === taskId && r.role === role && dayKey(r.startedAt, tz) === today && !wasNoWork(r));
}

/**
 * When the task first came back from review, or null (PLG-120): a reviewer's «вернуть» (outcome
 * "returned") or «приёмка владельца» (outcome "owner": the owner's remarks send it back too).
 * Executor runs from then on are reworks.
 */
function firstReturnAt(s: ChainSnapshot, taskId: string): number | null {
  const runs = [...(s.taskRuns.get(taskId) ?? []), ...s.runsToday.filter((r) => r.taskId === taskId)];
  const returns = runs.filter((r) => r.role === "reviewer" && r.endedAt && (r.outcome === "returned" || r.outcome === "owner")).map((r) => Date.parse(r.endedAt!));
  return returns.length > 0 ? Math.min(...returns) : null;
}

/** Why the queue will not start a reviewer on this task today (runsPerTaskPerDay), or null. */
export function reviewerDayLimit(s: ChainSnapshot, taskId: string): string | null {
  const limit = s.chain.limits.runsPerTaskPerDay;
  const started = dayRuns(s, taskId, "reviewer").length;
  return started >= limit ? `запусков проверяющего сегодня ${started} из ${limit}` : null;
}

/**
 * Why the queue will not start an executor on this task today, or null: runsPerTaskPerDay is used
 * up, or two executor runs failed today (twoFailures, again tomorrow). One rule for the queue, the
 * handoff's choice and the waiting choice (PLG-30). Refusals and launch errors are not counted
 * against the limit (wasNoWork); launch errors are failures, a provider's refusal for its usage
 * limit is not (PLG-80): the task did nothing wrong, and the choice keeps launches off the provider.
 * Reworks after the task came back from review have a count of their own, with the same limit
 * (PLG-120): first runs that waited for people used up the day, and the rework stood till tomorrow.
 * maxReworks bounds the reworks.
 */
export function executorDayLimit(s: ChainSnapshot, taskId: string): string | null {
  const runs = s.runsToday.filter((r) => r.taskId === taskId && r.role === "executor");
  const limit = s.chain.limits.runsPerTaskPerDay;
  const counted = dayRuns(s, taskId, "executor");
  const returned = firstReturnAt(s, taskId);
  const reworks = returned === null ? 0 : counted.filter((r) => Date.parse(r.startedAt) >= returned).length;
  const first = counted.length - reworks;
  if (returned === null && first >= limit) return `запусков исполнителя сегодня ${first} из ${limit}`;
  if (returned !== null && reworks >= limit) {
    return `доработок исполнителя сегодня ${reworks} из ${limit}${first > 0 ? `; запусков до возврата сегодня ещё ${first}, у них свой счёт` : ""}`;
  }
  if (runs.filter((r) => r.outcome === "failed" && !isLimitRefusal(r)).length >= 2) return "два запуска исполнителя сегодня не удались";
  return null;
}

export function buildQueue(
  s: ChainSnapshot,
  options: { exclude?: ReadonlySet<string>; awaitingOwner?: ReadonlySet<string>; deferred?: DeferredItem[] } = {},
): QueueItem[] {
  const unsorted = new Set(untriagedInbox(s).map((t) => t.id));
  const { chain, config } = s;
  const label = (key: LabelKey) => labelName(config, key);
  const has = (task: TaskView, key: LabelKey) => task.labels.includes(label(key));
  const resumes = new Map(s.resumes.map((r) => [r.taskId, r]));
  const reviewed = (task: TaskView) => {
    const since = inReviewSince(task);
    const runs = [...(s.taskRuns.get(task.id) ?? []), ...s.openRuns.filter((r) => r.taskId === task.id)];
    // A failed review (launch error, crash) is not a review: the queue retries it, twice at most.
    return runs.some((r) => r.role === "reviewer" && r.startedAt >= since && r.outcome !== "failed");
  };
  const items: QueueItem[] = [];
  const unblockedSince = new Map<string, string>();
  const ownerZone = ownerZoneHolds(s);
  for (const task of s.tasks) {
    if (task.id === s.home?.id || options.exclude?.has(task.id) || unsorted.has(task.id)) continue;
    if (!chain.projects.some((p) => p.toUpperCase() === task.prefix.toUpperCase())) continue;
    if (has(task, "epic")) continue; // epics get a lead in stage 4
    if (task.status === "in_review") {
      // Owner's attention is the labels approve, owner and question (owner-zones).
      if (has(task, "approve") || has(task, "owner") || has(task, "question") || options.awaitingOwner?.has(task.id) || reviewed(task)) continue;
      const reviewerLimit = reviewerDayLimit(s, task.id);
      if (reviewerLimit) {
        options.deferred?.push({ task, kind: "reviewer", reason: reviewerLimit });
        continue;
      }
      items.push({ task, kind: "reviewer", group: 2, resume: null });
      continue;
    }
    if (task.status !== "todo" || has(task, "question") || has(task, "owner") || isBlocked(task, has) || ownerZone.get(task.id)?.held) continue;
    const executorLimit = executorDayLimit(s, task.id);
    if (executorLimit) {
      options.deferred?.push({ task, kind: "executor", reason: executorLimit });
      continue;
    }
    const resume = resumes.get(task.id) ?? null;
    const unblocked = unblockedAt(s, task);
    if (unblocked) unblockedSince.set(task.id, unblocked);
    const group = has(task, "urgent") ? 1 : resume || unblocked ? 3 : 4;
    items.push({ task, kind: "executor", group, resume });
  }
  const resumeAt = (item: QueueItem) => item.resume?.createdAt ?? unblockedSince.get(item.task.id) ?? "";
  return items.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group;
    if (a.group === 1) return a.task.createdAt.localeCompare(b.task.createdAt);
    if (a.group === 2) return inReviewSince(a.task).localeCompare(inReviewSince(b.task));
    if (a.group === 3) return resumeAt(a).localeCompare(resumeAt(b));
    const firstA = a.task.id === s.state.firstTaskId ? 0 : 1;
    const firstB = b.task.id === s.state.firstTaskId ? 0 : 1;
    if (firstA !== firstB) return firstA - firstB;
    const rank = priorityRank(a.task.priority) - priorityRank(b.task.priority);
    if (rank !== 0) return rank;
    if (a.task.position !== b.task.position) return a.task.position - b.task.position;
    return a.task.createdAt.localeCompare(b.task.createdAt);
  });
}

// What the last handoff saw (PLG-66), kept in chain state refill_seen as JSON.
interface RefillBaseline {
  min: number;
  // Todo stayed below todoMin after its turn: it took from Backlog what it could.
  short: boolean;
  // It answered «Первой: нет» or named a task that does not fit.
  noWork: boolean;
  board: string[];
}

function writeBaseline(b: RefillBaseline): string {
  return JSON.stringify({ v: 2, ...b });
}

function readBaseline(raw: string | null): RefillBaseline | null {
  if (!raw || !raw.startsWith("{")) return null;
  try {
    const v = JSON.parse(raw) as Partial<RefillBaseline> & { v?: number };
    if (v.v !== 2 || typeof v.min !== "number" || !Array.isArray(v.board)) return null;
    return { min: v.min, short: v.short === true, noWork: v.noWork === true, board: v.board.filter((e): e is string => typeof e === "string") };
  } catch {
    return null;
  }
}

// The feed line of a used-up launchesPerDay (PLG-215): every launch of the chain since the start of
// its day counts — executors, reviewers, the handoff, products and epic leads (role product), the
// director; who took how many, and when the day ends — the day and the time in the chain's one zone
// (time.ts chainTimeZone, PLG-237), the zone of the feed's other times.
const LAUNCH_ROLES: Array<[RunRole, string]> = [
  ["executor", "исполнители"],
  ["reviewer", "проверяющие"],
  ["handoff", "передающий"],
  ["product", "продакты и ведущие эпиков"],
  ["director", "директор"],
];

export function launchesPauseText(s: ChainSnapshot, used: number): string {
  const { chain } = s;
  const tz = chainTimeZone(chain);
  const count = (role: RunRole) => s.runsToday.filter((r) => r.role === role).length;
  const parts = LAUNCH_ROLES.map(([role, name]) => [name, count(role)] as const).filter(([, n]) => n > 0).map(([name, n]) => `${name} ${n}`);
  const thisPass = used - s.runsToday.length;
  if (thisPass > 0) parts.push(`в этом проходе ${thisPass}`);
  return `Пауза: лимит запусков за сутки исчерпан — ${used} из ${chain.limits.launchesPerDay} (launchesPerDay${parts.length ? `; ${parts.join(", ")}` : ""}). Новые запуски — с ${formatWaitTime(nextDayStart(s.now, tz), tz)}, работающие доделывают ход.`;
}
