// Carries out the decider's actions (design/README.md §9, §10, §14, §17).
// In dry-run every action that would change something becomes a journal line.
import { execFile } from "node:child_process";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TasksApiStore, TasksDomain } from "../domain";
import { join } from "node:path";
import { copyHeads, createReviewCopy, findReviewTargets, removeReviewCopy, type ReviewCopy } from "../fork/review-copy";
import { agentLabel, roleWho } from "./continuation";
import { approveRunReason, LEAD_STEP, leadRunReason, openQuestion, productRunReason, questionText, URGENT_LINE, urgentRunReason } from "./ladder";
import { leadCarries } from "./epic-run";
import { refCommit, resolveTaskBase, reviewBase, taskBaseBranch, worktreeStart } from "../fork/task-base";
import { reviewSource, taskProjectRoot } from "./review-source";
import { putNotice } from "./outbox";
import { loadLiveAgents } from "./snapshot";
import { describeWorkspace } from "../fork/workspace";
import type { Preset } from "../types";
import { disabledProviders, labelName, type ChainConfig, type LabelKey, type RelayConfig } from "./config";
import type { Action, ChainSnapshot } from "./model";
import { approveDirectorInstructions, executorInstructions, handoffInstructions, handoffRunReason, handoffWakeText, leadInstructions, productInstructions, reviewerInstructions, urgentDirectorInstructions, urgentProductInstructions, urgentToDirector } from "./prompts";
import { STATUS_LABELS } from "../../shared/constants";
import { RELAY_ACTOR, type EventType, type RelayRun, type RelayState } from "./state";
import { buildQueue, executorDayLimit } from "./decide";
import { chainTimeZone, dayKey } from "./time";

type PaseoApi = PluginHandlerContext["paseo"];

export const RELAY_AUTHOR = "Эстафета";
const LOCAL_WORKSPACE_KINDS = new Set(["directory", "local_checkout"]);

export interface ActContext {
  store: TasksApiStore;
  domain: TasksDomain;
  paseo: PaseoApi;
  state: RelayState;
  config: RelayConfig;
  chain: ChainConfig;
  snapshot: ChainSnapshot;
  now: number;
  runCommand?: (command: string, args: string[]) => Promise<void>;
  log?: (message: string) => void;
}

export function runFile(command: string, args: string[], timeoutMs = 70_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(new Error(`${error.message}${stderr ? `: ${String(stderr).trim()}` : ""}`), { exitCode: typeof error.code === "number" ? error.code : null }));
      else resolve(String(stdout));
    });
  });
}

export const workspaceDirectory = describeWorkspace;

// The executor's folder and branch at review start, and the branch tip now.
export async function executorHeadRef(dir: string): Promise<{ head: string; ref: string } | null> {
  try {
    const head = (await runFile("git", ["-C", dir, "rev-parse", "HEAD"], 15_000)).trim();
    const branch = (await runFile("git", ["-C", dir, "symbolic-ref", "--short", "-q", "HEAD"], 15_000).catch(() => "")).trim();
    return head ? { head, ref: JSON.stringify({ dir, branch: branch || null }) } : null;
  } catch {
    return null;
  }
}

// Reflog subjects of HEAD that write code: the reviewer committed (merged, cherry-picked…) in its copy.
const WRITES = /^(commit|merge|cherry-pick|revert|rebase|am|pull)\b/;

// The guard value of a reviewer copy (PLG-28): how many code-writing moves each of its worktrees'
// HEAD made. Checking out another commit in the copy is allowed and does not count; a commit does.
// null: a worktree is gone, nothing to compare.
export async function copyFingerprint(paths: readonly string[]): Promise<string | null> {
  const counts: number[] = [];
  for (const path of paths) {
    let log: string;
    try {
      log = await runFile("git", ["-C", path, "reflog", "show", "--format=%gs", "HEAD"], 15_000);
    } catch {
      return null;
    }
    counts.push(log.split("\n").filter((line) => WRITES.test(line.trim())).length);
  }
  return `writes:${counts.join(",")}`;
}

export async function headOfRun(paseo: PaseoApi, run: RelayRun): Promise<string | null> {
  if (run.headRef) {
    const parsed = JSON.parse(run.headRef) as { dir: string; branch: string | null } | { copy: [string, string][] };
    if ("copy" in parsed) return copyFingerprint(parsed.copy.map(([path]) => path));
    const { dir, branch } = parsed;
    try {
      return (await runFile("git", ["-C", dir, "rev-parse", "--verify", "-q", branch ? `refs/heads/${branch}` : "HEAD"], 15_000)).trim() || null;
    } catch {
      return null;
    }
  }
  return run.workspaceId ? gitHeadOf(paseo, run.workspaceId) : null;
}

export async function gitHeadOf(paseo: PaseoApi, workspaceId: string): Promise<string | null> {
  const ws = await workspaceDirectory(paseo, workspaceId);
  if (!ws?.directory) return null;
  try {
    return (await runFile("git", ["-C", ws.directory, "rev-parse", "HEAD"], 15_000)).trim() || null;
  } catch {
    return null;
  }
}

function describe(action: Action, snapshot: ChainSnapshot): string {
  const key = (id: string) => snapshot.tasks.find((t) => t.id === id)?.key ?? id;
  switch (action.kind) {
    case "launchExecutor":
      return `запустить исполнителя «${action.presetName}» на ${key(action.taskId)} (${action.reason}${action.urgent ? ", срочно" : ""})`;
    case "launchReviewer":
      return `запустить проверяющего «${action.presetName}» на ${key(action.taskId)} (круг ${action.round})`;
    case "launchHandoff":
      return `запустить передающего «${action.presetName}»`;
    case "launchProduct":
      return `запустить продакта ${action.prefix} «${action.presetName}» на вопросы: ${action.taskIds.map(key).join(", ")}`;
    case "launchLead":
      return `запустить ведущего эпика ${key(action.taskId)} (продакт ${action.prefix} «${action.presetName}», ${LEAD_STEP[action.phase]})`;
    case "launchApprove":
      return `приёмка: запустить директора «${action.presetName}» на ${key(action.taskId)} (${action.what})`;
    case "launchUrgent":
      return `срочно: запустить ${action.stage === "director" ? "директора" : `продакта ${action.prefix}`} «${action.presetName}» на ${key(action.taskId)} (${action.why})`;
    case "adoptContinuation":
      return `${key(action.taskId)}: продолжение сбойной сессии ${roleWho(action.role, action.reason ?? null, "genitive")} — агент ${action.agentId.slice(0, 8)} получает свой запуск и привязывается к задаче`;
    case "attachContinuation":
      return `${key(action.taskId)}: продолжение сбойной сессии агента ${action.ofAgentId.slice(0, 8)} (не эстафеты) — агент ${action.agentId.slice(0, 8)} привязывается к задаче`;
    case "send":
      return `написать агенту ${action.agentId}: ${action.text.slice(0, 80)}`;
    case "notify":
      return `уведомление ${action.channel ?? "decision"} (${action.taskKey}): ${action.message}`;
    case "comment":
      return `комментарий в ${key(action.taskId)}: ${action.body.slice(0, 80)}`;
    case "setStatus":
      return `${key(action.taskId)}: ${[action.status && `статус ${action.status}`, action.addLabels?.length && `+${action.addLabels.join(",")}`, action.removeLabels?.length && `−${action.removeLabels.join(",")}`].filter(Boolean).join(" ")}`;
    case "putResume":
      return `${key(action.resume.taskId)}: продолжение (${action.resume.reason})`;
    case "clearWait":
      return `${key(action.taskId)}: ожидание по сроку снято`;
    case "ownerAcceptance":
      return `${key(action.taskId)}: на приёмку — решает директор (${action.reason})`;
    case "archiveAgent":
      return `архивировать агента ${action.agentId}`;
    case "archiveCard":
      return `${key(action.taskId)}: в архив рабочее место ${action.workspaceIds.join(", ")}`;
    case "closeRun":
      return `закрыть запуск ${action.runId} (${action.outcome})`;
    case "chainState":
      return `состояние цепочки ${JSON.stringify(action.patch)}`;
    case "journal":
      return action.text;
    case "summary":
      return `сводка: работает ${action.working}, в очереди ${action.queued}`;
  }
}

export interface EventMeta {
  type?: EventType;
  taskId?: string | null;
  actor?: string | null;
}

export type Journal = (text: string, key?: string, meta?: EventMeta) => void;

// Feed type and task of an action the code carried out (§19c). Journal lines carry their own.
function eventOf(action: Action, state: RelayState): { type: EventType; taskId: string | null } | null {
  switch (action.kind) {
    case "closeRun": {
      const run = state.getRun(action.runId);
      const verdict = run?.role === "reviewer" && ["accepted", "returned", "owner"].includes(action.outcome);
      return { type: verdict ? "verdict" : "run", taskId: run?.taskId ?? null };
    }
    case "setStatus":
      return { type: "status", taskId: action.taskId };
    case "comment":
      return { type: "comment", taskId: action.taskId };
    case "ownerAcceptance":
      return { type: "owner", taskId: action.taskId };
    case "notify":
      return { type: "notify", taskId: null };
    case "send":
      return { type: "send", taskId: action.nudgeTaskId ?? (action.nudgeRunId ? state.getRun(action.nudgeRunId)?.taskId ?? null : null) };
    case "archiveAgent":
      return { type: "archive", taskId: action.taskId ?? (action.runId ? state.getRun(action.runId)?.taskId ?? null : null) };
    case "archiveCard":
      return { type: "archive", taskId: action.taskId };
    case "launchExecutor":
    case "launchReviewer":
      return { type: "launch", taskId: action.taskId };
    case "launchHandoff":
      return { type: "launch", taskId: null };
    case "launchProduct":
      return { type: "launch", taskId: action.taskIds[0] ?? null };
    case "launchUrgent":
    case "launchApprove":
    case "launchLead":
      return { type: "launch", taskId: action.taskId };
    default:
      return null;
  }
}

function eventText(action: Action, snapshot: ChainSnapshot, state: RelayState): string {
  if (action.kind === "closeRun") {
    const run = state.getRun(action.runId);
    const role = run?.role === "reviewer" ? "проверяющий" : run?.role === "handoff" ? "передающий" : run?.role === "product" ? "продакт" : run?.role === "director" ? "директор" : "исполнитель";
    const key = run ? snapshot.tasks.find((t) => t.id === run.taskId)?.key ?? run.taskId : action.runId;
    return `${key}: ${role} — ${action.outcome}${action.detail ? ` (${action.detail})` : ""}${action.suggestion ? `, предлагает ${action.suggestion}` : ""}`;
  }
  return describe(action, snapshot);
}

export async function act(actions: readonly Action[], ctx: ActContext): Promise<void> {
  const { store, state, chain, snapshot } = ctx;
  const tz = chainTimeZone(chain);
  const today = dayKey(ctx.now, tz);
  const home = snapshot.home;
  const log = ctx.log ?? ((message: string) => console.info(`Tasks relay [${chain.id}]: ${message}`));
  const keyOf = (taskId: string | null | undefined) =>
    taskId ? snapshot.tasks.find((t) => t.id === taskId)?.key ?? store.tasks.getTask(taskId)?.key ?? null : null;
  const record = (type: EventType, text: string, taskId: string | null | undefined, actor?: string | null, taskKey?: string | null) =>
    state.addEvent({ chainId: chain.id, taskId: taskId ?? null, taskKey: taskKey ?? keyOf(taskId), type, text, actor: actor ?? RELAY_ACTOR, dryRun: snapshot.dryRun });

  // A journal line is an event; until the feed screen exists it is also a system comment in the home task.
  const writeJournal = (text: string, meta: EventMeta = {}) => {
    log(text);
    record(meta.type ?? "note", text, meta.taskId, meta.actor);
    if (!home) return;
    const body = snapshot.dryRun ? `[dry-run] ${text}` : text;
    store.tasks.createComment({ taskId: home.id, kind: "system", authorName: RELAY_AUTHOR, presetName: null, threadId: null, body });
    state.updateChainState(chain.id, { lastJournal: body });
  };
  const journalOnce: Journal = (text, key, meta) => {
    if (key && !state.once(key)) return;
    writeJournal(text, meta);
  };

  for (const action of actions) {
    if (action.kind === "summary") continue;
    try {
      if (action.kind === "journal") {
        journalOnce(action.text, action.onceKey, { type: action.event, taskId: action.taskId, actor: action.actor });
        continue;
      }
      if (snapshot.dryRun) {
        // Bookkeeping that only mirrors facts is kept; everything else is only described.
        if (action.kind === "closeRun" || action.kind === "chainState") {
          if (action.kind === "closeRun") {
            state.closeRun(action.runId, action.outcome, action);
            const event = eventOf(action, state)!;
            record(event.type, eventText(action, snapshot, state), event.taskId);
          } else state.updateChainState(chain.id, action.patch);
          continue;
        }
        const text = `было бы: ${describe(action, snapshot)}`;
        const event = eventOf(action, state);
        journalOnce(text, `dry:${chain.id}:${today}:${text}`, { type: event?.type ?? "note", taskId: event?.taskId });
        continue;
      }
      const done = await perform(action, ctx, journalOnce);
      // Launches write their own event (with the preset actually used); the rest is recorded here.
      const event = done === false || action.kind.startsWith("launch") ? null : eventOf(action, state);
      if (event) record(event.type, eventText(action, snapshot, state), event.taskId, null, action.kind === "notify" ? action.taskKey : undefined);
    } catch (error) {
      const event = eventOf(action, state);
      journalOnce(`Ошибка: ${describe(action, snapshot)} — ${(error as Error).message}`, `error:${chain.id}:${today}:${action.kind}:${(error as Error).message}`, {
        type: "error",
        taskId: event?.taskId,
      });
    }
  }
}

// Returns false when the action turned out to be a no-op (already done once, task gone).
async function perform(action: Exclude<Action, { kind: "journal" | "summary" }>, ctx: ActContext, journal: Journal): Promise<boolean | void> {
  const { store, domain, paseo, state, config, chain, snapshot } = ctx;
  const task = (id: string) => store.tasks.getTask(id);
  const presetByName = (name: string) => store.tasks.listPresets().find((p) => p.name === name);
  const today = dayKey(ctx.now, chainTimeZone(chain));
  // Every relay launch: delegate's own quota fallback does not swap the preset for one of a provider
  // switched off in relay.json (PLG-266); delegate by hand is not touched.
  const delegate = (input: Record<string, unknown>) =>
    domain.delegate({ ...input, forkSkipProviders: disabledProviders(chain) } as unknown as Parameters<TasksDomain["delegate"]>[0], paseo);

  switch (action.kind) {
    case "closeRun":
      state.closeRun(action.runId, action.outcome, action);
      return;
    case "chainState":
      state.updateChainState(chain.id, action.patch);
      return;
    case "putResume":
      state.putResume(action.resume);
      return;
    case "clearWait":
      state.takeWait(action.taskId);
      return;
    case "comment":
      if (action.onceKey && !state.once(action.onceKey)) return false;
      store.tasks.createComment({ taskId: action.taskId, kind: "system", authorName: RELAY_AUTHOR, presetName: null, threadId: null, body: action.body });
      return;
    case "send": {
      if (!state.once(action.onceKey)) return false;
      await paseo.agents.ref(action.agentId).send(action.text);
      if (action.nudgeTaskId) store.tasks.setTaskNudgedAt(action.nudgeTaskId, new Date(ctx.now).toISOString());
      if (action.nudgeRunId) state.setNudgeTurns(action.nudgeRunId, action.nudgeTurns ?? 0);
      return;
    }
    case "notify": {
      // Queued; flushOutbox (after the pass) batches and sends (§19d).
      const added = putNotice(store.db, { key: action.onceKey, chainId: chain.id, taskKey: action.taskKey, channel: action.channel ?? "decision", text: action.message, holdMinutes: action.holdMinutes }, ctx.now);
      return added ? undefined : false;
    }
    case "setStatus": {
      const current = task(action.taskId);
      if (!current) return false;
      const labels = ensureLabels(store, current.projectId, config, [...(action.addLabels ?? []), ...(action.removeLabels ?? [])]);
      const ids = new Set(store.tasks.listTaskLabels(current.id).map((l) => l.labelId));
      for (const key of action.addLabels ?? []) ids.add(labels.get(key)!);
      for (const key of action.removeLabels ?? []) ids.delete(labels.get(key)!);
      const result = domain.updateTask({
        taskId: current.id,
        ...(action.status && action.status !== current.status ? { status: action.status } : {}),
        labelIds: [...ids],
        authorName: RELAY_AUTHOR,
      });
      if (result && typeof result === "object" && "ok" in result && result.ok === false) {
        throw new Error(String((result as { error?: { message?: string } }).error?.message ?? "update failed"));
      }
      return;
    }
    case "ownerAcceptance": {
      const current = task(action.taskId);
      if (!current) return false;
      const run = state.insertRun({ chainId: chain.id, role: "reviewer", taskId: current.id, reason: "owner" });
      state.closeRun(run.id, "owner", { detail: action.reason });
      await perform({ kind: "setStatus", taskId: current.id, addLabels: ["approve"] }, ctx, journal);
      store.tasks.createComment({ taskId: current.id, kind: "system", authorName: RELAY_AUTHOR, presetName: null, threadId: null, body: `Эстафета: приёмка — решает директор (владелец, если в результате его зона): ${action.reason}. «Директор: да» или снятая метка ${labelName(config, "approve")} принимает; другой ответ вернёт задачу на доработку.` });
      await perform({ kind: "notify", taskKey: current.key, message: `«${current.title}» (${current.key}): приёмка — решает директор (${action.reason}).`, onceKey: `notify:owner:${run.id}` }, ctx, journal);
      return;
    }
    case "launchExecutor": {
      const current = task(action.taskId);
      const preset = presetByName(action.presetName);
      if (!current) return;
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      let baseBranch: string | null;
      let baseRef: string | null = null;
      let baseCommit: string | null = null;
      // A preset without worktrees works in the project's shared folder (PLG-102): the task's base is
      // then where the executor starts its branch and what the reviewer diffs from, not a new worktree.
      const sharedFolder = preset.environmentKind !== "new-worktree";
      let forkWorktreeSource: { kind: "worktree"; cwd: string; action: "branch-off"; baseBranch: string; worktreeSlug: string } | undefined;
      try {
        baseBranch = taskBaseBranch(current.description);
        if (baseBranch) {
          const root = await taskProjectRoot(paseo, store, current.id);
          if (!root) throw new Error("Не найден репозиторий проекта для базовой ветки");
          baseRef = await resolveTaskBase(root, baseBranch);
          if (sharedFolder) baseCommit = await refCommit(root, baseRef);
          else forkWorktreeSource = { kind: "worktree", cwd: root, action: "branch-off", baseBranch: baseRef, worktreeSlug: current.key.toLowerCase() };
        }
      } catch (error) {
        // A launch refused over the task's own settings goes up the ladder like any question (PLG-102):
        // «Вопрос:» + question wakes the product of the project on the next pass. It must not burn
        // provider retries or block the queue, nor sit On Hold with nobody to wake.
        const reason = (error as Error).message;
        const prefix = current.key.split("-")[0]!.toUpperCase();
        const body = `Вопрос: продакту ${prefix} — исполнитель ${current.key} не запущен: ${reason}. Исправьте строку «База: <ветка>» в описании задачи (ветка должна быть локально или в origin репозитория проекта) или уберите её, чтобы взять базу заготовки; затем ответьте «Продакт: …» и верните задачу в Todo.`;
        await perform({ kind: "setStatus", taskId: current.id, status: "on_hold", addLabels: ["question"] }, ctx, journal);
        store.tasks.createComment({ taskId: current.id, kind: "system", authorName: RELAY_AUTHOR, presetName: null, threadId: null, body });
        journal(`${current.key}: исполнитель не запущен — ${reason}. Вопрос продакту ${prefix}, задача On Hold с меткой ${labelName(config, "question")}.`, undefined, { type: "error", taskId: current.id });
        return false;
      }
      const run = state.insertRun({ chainId: chain.id, role: "executor", taskId: current.id, presetName: preset.name, provider: preset.providerId, attempt: action.attempt, reason: action.reason });
      const resume = action.resume ?? null;
      let started: { threadId: string; workspaceId: string | null };
      // delegate (fork) starts in the task's live workspace, so a retry or continuation keeps its branch.
      const sameWorkspace = Boolean(resume?.workspaceId && (await describeWorkspace(paseo, resume.workspaceId))?.archived === false);
      const extra = executorInstructions({
        chain: chain.id,
        key: current.key,
        skill: config.skills.executor,
        baseBranch: baseBranch ?? preset.baseBranch,
        baseRef,
        sharedFolder: Boolean(baseBranch) && sharedFolder,
        retryError: action.retryError ?? null,
        resume: resume && resume.reason !== "retry" ? { reason: resume.reason, reportCommentId: resume.reportCommentId, note: resume.note, sameWorkspace } : null,
      });
      try {
        started = await delegate({ taskId: current.id, presetId: preset.id, extraInstructions: extra, ...(forkWorktreeSource ? { forkWorktreeSource } : {}) });
      } catch (error) {
        const message = (error as Error).message;
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${message}` });
        if (action.attempt < 2) {
          // One retry on the fallback preset, through the queue like a failed turn.
          state.putResume({ taskId: current.id, reason: "retry", workspaceId: resume?.workspaceId ?? null, reportCommentId: null, note: `запуск не удался: ${message}` });
        } else {
          // Same as two failed turns (decide.ts twoFailures, §19d): an automation failure, not the
          // owner's decision. The task waits in Todo, the queue skips it today (two failed runs)
          // and tries again tomorrow; one line in the daily digest.
          state.takeResume(current.id);
          await perform({ kind: "setStatus", taskId: current.id, status: "todo" }, ctx, journal);
          journal(`${current.key}: две попытки запуска исполнителя не удались (${message}); снова — завтра.`, `two-failures:${run.id}`, { type: "error", taskId: current.id });
          await perform({ kind: "notify", channel: "digest", taskKey: current.key, message: `${current.key} «${current.title}»: две попытки запуска исполнителя не удались (${message}), повтор завтра.`, onceKey: `notify:two-failures:${run.id}` }, ctx, journal);
        }
        throw error;
      }
      if (resume) state.takeResume(current.id);
      const used = startedPreset(store, current.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      if (baseBranch) {
        // The reviewer diffs from this commit: the base refs may move while the task is in work.
        // In a shared folder the executor branches off the base itself — the base's commit at launch.
        const place = !sharedFolder && started.workspaceId ? await describeWorkspace(paseo, started.workspaceId) : null;
        const start = sharedFolder ? baseCommit : place?.kind === "worktree" && place.directory ? await worktreeStart(place.directory) : null;
        if (start) state.setRunBase(run.id, baseBranch, start);
        else journal(`${current.key}: коммит старта от базы ${baseBranch} прочитать не удалось — проверяющий получит саму ветку.`, `base-start:${run.id}`, { type: "error", taskId: current.id });
      }
      journal(`Запущен «${used.name}» (${used.providerId}) на ${current.key}${action.reason === "retry" ? " (повтор)" : action.reason === "resume" ? (action.resume?.reason === "orphan" ? " (продолжение: прошлый исполнитель упал)" : action.resume?.reason === "restart" ? " (продолжение: сессию закрыл перезапуск демона)" : action.resume?.reason === "spawn" ? " (продолжение: процесс прошлого исполнителя не запустился)" : action.resume?.reason === "waiting" ? " (продолжение: дождались блокирующих задач)" : action.resume?.reason === "wait-until" ? " (продолжение: дождались срока ожидания)" : " (продолжение)") : ""}${action.urgent ? ", срочно" : ""}${whyText(action.why, used, preset)}.`, undefined, { type: "launch", taskId: current.id });
      return;
    }
    case "launchReviewer": {
      const current = task(action.taskId);
      const preset = presetByName(action.presetName);
      if (!current) return;
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      const executorPreset = store.tasks.listPresets().find((p) => p.name === state.listRunsForTask(current.id).filter((r) => r.role === "executor").at(-1)?.presetName);
      // The executor's folder, or the repository of its removed worktree (PLG-68).
      const place = await reviewSource(paseo, store, current.id, action.executorWorkspaceId ?? null);
      const headAt = place.dir ? await executorHeadRef(place.dir) : null;
      const run = state.insertRun({ chainId: chain.id, role: "reviewer", taskId: current.id, presetName: preset.name, provider: preset.providerId, attempt: action.attempt, headBefore: headAt?.head ?? null, headRef: headAt?.ref ?? null });
      // The reviewer gets its own temporary copy of the executor's work (§14.1), cut at the
      // repositories and commits the executor named in its reports (PLG-28).
      let copy: ReviewCopy | null = null;
      const source = place.dir;
      if (place.gone) {
        const where = place.gone === "?" ? "рабочего места исполнителя больше нет" : `рабочей копии исполнителя ${place.gone} больше нет`;
        journal(`${current.key}: ${where} — ${source ? `копия для проверяющего из репозитория проекта ${source}` : "копию сделать не из чего"}.`, `place-gone:${run.id}`, { type: "note", taskId: current.id });
      }
      if (source) {
        try {
          // A removed worktree's branch helps when the report names no commit; a commit in the report wins.
          const report = executorReports(store, state, current.id, action.reportCommentId) + (place.gone && place.branch ? `\nветка ${place.branch}` : "");
          const targets = await findReviewTargets(source, report);
          copy = await createReviewCopy(join(store.dataDir, "review-copies"), source, `${current.key.toLowerCase()}-${run.id.slice(0, 8)}`, targets);
        } catch (error) {
          journal(`${current.key}: копию для проверяющего сделать не удалось (${(error as Error).message}), он смотрит рабочее место исполнителя.`, `copy-failed:${run.id}`, { type: "error", taskId: current.id });
        }
        if (copy) {
          state.setReviewCopy(run.id, JSON.stringify(copy));
          // The guard watches the reviewer's own commits in the copy, not the shared project folder
          // another agent may commit to (PLG-28).
          const heads = copyHeads(copy);
          const before = heads.length > 0 ? await copyFingerprint(heads.map(([path]) => path)) : null;
          if (before) state.setRunHead(run.id, before, JSON.stringify({ copy: heads }));
        }
      }
      const base = await reviewBase({
        description: current.description,
        presetBase: executorPreset?.baseBranch ?? null,
        projectRoot: () => taskProjectRoot(paseo, store, current.id),
        fallbackDir: place.dir,
        runs: state.listRunsForTask(current.id).filter((r) => r.role === "executor"),
        head: copy?.repos?.find((r) => r.place === "root")?.head ?? headAt?.head ?? null,
      });
      const extra = (copyPath: string | null) => reviewerInstructions({
        chain: chain.id,
        key: current.key,
        skill: config.skills.reviewer,
        baseBranch: base.branch,
        baseRef: base.ref,
        baseStart: base.start,
        baseError: base.error,
        round: action.round,
        maxRounds: chain.limits.maxReworks + 1,
        reportCommentId: action.reportCommentId,
        workspaceDirectory: place.gone ? null : source,
        executorPlaceGone: place.gone,
        copyDirectory: copyPath,
        copyHead: copyPath ? copy!.head : null,
        copyRepos: copyPath ? copy!.repos ?? null : null,
      });
      const delegateReviewer = (copyPath: string | null) =>
        delegate({ taskId: current.id, presetId: preset.id, extraInstructions: extra(copyPath), ...(copyPath ? { forkWorkspaceDirectory: copyPath } : {}) });
      let started: { threadId: string; workspaceId: string | null };
      try {
        try {
          started = await delegateReviewer(copy?.path ?? null);
        } catch (error) {
          if (!copy) throw error;
          // Paseo did not take the copy as a workspace: the reviewer reads the executor's place as before.
          journal(`${current.key}: рабочее место в копии не создалось (${(error as Error).message}), проверяющий запущен в рабочем месте исполнителя.`, `copy-ws-failed:${run.id}`, { type: "error", taskId: current.id });
          await removeReviewCopy(copy);
          state.setReviewCopy(run.id, null);
          state.setRunHead(run.id, headAt?.head ?? null, headAt?.ref ?? null);
          copy = null;
          started = await delegateReviewer(null);
        }
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      }
      const used = startedPreset(store, current.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(`Проверка ${current.key}: запущен «${used.name}» (${used.providerId}, круг ${action.round})${whyText(action.why, used, preset)}.`, undefined, { type: "launch", taskId: current.id });
      return;
    }
    case "launchHandoff": {
      const home = snapshot.home;
      if (!home) return;
      const preset = presetByName(action.presetName);
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      // The run remembers a changed plan and the owner's replies, so its retry still has them (PLG-70,
      // PLG-137): planMtimeSeen and ownerSeen move now.
      const reason = handoffRunReason(action);
      const run = state.insertRun({ chainId: chain.id, role: "handoff", taskId: home.id, presetName: preset.name, provider: preset.providerId, attempt: action.attempt, ...(reason ? { reason } : {}) });
      if (action.retryOfRunId) state.moveHandedOff(action.retryOfRunId, run.id);
      state.markHandedOff(action.reportRunIds, run.id);
      if (action.planMtime !== null) state.updateChainState(chain.id, { planMtimeSeen: action.planMtime });
      if (action.ownerSeen) state.updateChainState(chain.id, { ownerSeen: action.ownerSeen });
      const replies = (action.ownerReplies ?? []).flatMap((id) => {
        const comment = store.tasks.getComment(id);
        const t = comment ? snapshot.tasks.find((x) => x.id === comment.taskId) : undefined;
        return comment && t ? [{ key: t.key, status: t.status, body: comment.body }] : [];
      });
      const reports = state.listHandedTo(run.id).map((r) => {
        const t = store.tasks.getTask(r.taskId);
        const body = r.reportCommentId ? store.tasks.getComment(r.reportCommentId)?.body : null;
        return { key: t?.key ?? r.taskId, outcome: r.outcome ?? "?", body: body ?? r.detail ?? "(отчёта нет)" };
      });
      const extra = handoffInstructions({
        chain: chain.id,
        skill: config.skills.handoff,
        planFile: chain.planFile,
        projects: chain.projects,
        limits: `Запусков сегодня: ${snapshot.runsToday.length + 1} из ${chain.limits.launchesPerDay}; исполнителей одновременно: ${chain.concurrency}; на доске не больше ${config.maxAgents}${projectLimitsText(chain)}.`,
        board: snapshot.tasks
          .filter((t) => t.id !== home.id && t.status !== "done" && t.status !== "canceled")
          .map((t) => `${t.key} · ${t.status} · ${t.priority} · ${t.labels.join(",") || "—"} · ${t.title}`),
        reports,
        queue: buildQueue(snapshot).map((item) => `${item.task.key} (${item.kind === "reviewer" ? "проверка" : `группа ${item.group}`})`),
        journal: home.comments.filter((c) => c.authorName === RELAY_AUTHOR).slice(-5).map((c) => c.body.split("\n")[0]!),
        refill: action.refill ?? null,
        ownerReplies: replies,
        inbox: (action.inbox ?? []).map((id) => snapshot.tasks.find((t) => t.id === id)).filter((t): t is NonNullable<typeof t> => Boolean(t)).map((t) => `${t.key} · ${t.title}`),
        // A choice the queue will not start today is not «waiting» (PLG-30).
        pendingFirst: snapshot.tasks.find((t) => t.id === snapshot.state.firstTaskId && t.status === "todo" && executorDayLimit(snapshot, t.id) === null)?.key ?? null,
        planChanged: action.planChanged === true,
        retry: Boolean(action.retryOfRunId),
      });
      let started: { threadId: string; workspaceId: string | null };
      const homeStatus = store.tasks.getTask(home.id)?.status;
      try {
        started = await delegate({ taskId: home.id, presetId: preset.id, extraInstructions: extra });
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      } finally {
        // delegate moves Backlog to In Progress; the home task keeps its status (§10).
        if (homeStatus && store.tasks.getTask(home.id)?.status !== homeStatus) store.tasks.updateTask(home.id, { status: homeStatus });
      }
      const used = startedPreset(store, home.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(
        `Запущен передающий «${used.name}» (${used.providerId})${reports.length > 0 ? `, отчёты: ${reports.map((r) => r.key).join(", ")}` : ""}${action.refill ? `, пополнить Todo: ${action.refill.todo} из ${action.refill.min}${action.refill.held?.length ? ` (не считаются ждущие дневного лимита: ${action.refill.held.join(", ")})` : ""}` : ""}${handoffWakeText(action)}${whyText(action.why, used, preset)}.`,
        undefined,
        { type: "launch", taskId: home.id },
      );
      return;
    }
    case "launchProduct": {
      // The product answers questions from below (PLG-49): the run and the session sit on the first
      // question task, which keeps its status; the other tasks are in the instructions.
      const questions = action.taskIds.map((id) => snapshot.tasks.find((t) => t.id === id)).filter((t): t is NonNullable<typeof t> => Boolean(t));
      const first = questions[0];
      if (!first) return false;
      const preset = presetByName(action.presetName);
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      const run = state.insertRun({ chainId: chain.id, role: "product", taskId: first.id, presetName: preset.name, provider: preset.providerId, attempt: action.attempt, reason: productRunReason(action.prefix, questions.map((t) => t.id)) });
      // The same open question decide.ts gave the product (PLG-103): a «Вопрос:» line or the label alone.
      const asked = (t: (typeof questions)[number]) => {
        const open = openQuestion(config, snapshot.tasks, t, labelName(config, "question"), [...snapshot.taskRuns.values()].flat().concat(snapshot.openRuns));
        if (!open) return "(открытый вопрос не найден — прочитай задачу)";
        return open.by === "line" ? open.comment.body : questionText(open);
      };
      const extra = productInstructions({
        chain: chain.id,
        skill: config.skills.lead,
        prefix: action.prefix,
        questions: questions.map((t) => ({ key: t.key, title: t.title, status: STATUS_LABELS[t.status], question: asked(t) })),
      });
      const firstStatus = store.tasks.getTask(first.id)?.status;
      let started: { threadId: string; workspaceId: string | null };
      try {
        started = await delegate({ taskId: first.id, presetId: preset.id, extraInstructions: extra });
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      } finally {
        // delegate moves the task to In Progress; a question task keeps its status.
        if (firstStatus && store.tasks.getTask(first.id)?.status !== firstStatus) store.tasks.updateTask(first.id, { status: firstStatus });
      }
      const used = startedPreset(store, first.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(
        `Запущен продакт ${action.prefix} «${used.name}» (${used.providerId}) на вопросы снизу: ${questions.map((t) => t.key).join(", ")}${whyText(action.why, used, preset)}.`,
        undefined,
        { type: "launch", taskId: first.id },
      );
      return;
    }
    case "launchLead": {
      // The lead of an epic (PLG-85, design §16): the product of the epic's project, on the epic.
      // delegate moves a Todo epic to In Progress — the plan phase (§16.1); it stays there.
      const task = snapshot.tasks.find((t) => t.id === action.taskId);
      if (!task) return false;
      const promptInput = {
        chain: chain.id,
        skill: config.skills.lead,
        prefix: action.prefix,
        key: task.key,
        title: task.title,
        phase: action.phase,
        items: action.items ?? [],
        successor: action.successor ?? false,
        turns: action.turns,
        maxTurns: action.maxTurns,
      };
      // What the turn carries, for the feed (PLG-158): «Вопрос из PLG-7», «вердикт PLG-8 (принято)».
      const carries = leadCarries(action.items ?? []);
      if (action.agentId) {
        // The lead's session of the last turn goes on (§16.5): a new run on it and the prompt.
        const before = state.listRunsOfAgent(action.agentId).at(-1);
        const run = state.insertRun({ chainId: chain.id, role: "product", taskId: task.id, agentId: action.agentId, workspaceId: before?.workspaceId ?? null, presetName: before?.presetName ?? (action.presetName || null), provider: before?.provider ?? null, attempt: action.attempt, reason: leadRunReason(action.prefix, task.id, action.phase) });
        try {
          await paseo.agents.ref(action.agentId).send(leadInstructions({ ...promptInput, continued: true }));
        } catch (error) {
          state.closeRun(run.id, "failed", { detail: `сообщение ведущему не ушло: ${(error as Error).message}` });
          throw error;
        }
        journal(
          `Эпик ${task.key}: ведущему (та же сессия ${action.agentId}, ход ${(action.turns ?? 0) + 1}) — ${LEAD_STEP[action.phase]}${carries}.`,
          undefined,
          { type: "launch", taskId: task.id },
        );
        return;
      }
      const preset = presetByName(action.presetName);
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      const run = state.insertRun({ chainId: chain.id, role: "product", taskId: task.id, presetName: preset.name, provider: preset.providerId, attempt: action.attempt, reason: leadRunReason(action.prefix, task.id, action.phase) });
      const extra = leadInstructions(promptInput);
      let started: { threadId: string; workspaceId: string | null };
      try {
        started = await delegate({ taskId: task.id, presetId: preset.id, extraInstructions: extra });
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      }
      const used = startedPreset(store, task.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(
        `Эпик ${task.key}: запущен ведущий — продакт ${action.prefix} «${used.name}» (${used.providerId}), шаг: ${action.phase === "plan" ? "план на утверждение" : action.phase === "slice" ? "нарезка подзадач" : LEAD_STEP[action.phase]}${action.successor ? " (новый ведущий)" : ""}${carries}${whyText(action.why, used, preset)}.`,
        undefined,
        { type: "launch", taskId: task.id },
      );
      return;
    }
    case "launchUrgent": {
      // Urgent from below (PLG-57): the product of the task's project, or the director in its own
      // folder (relay.json directorDirectory), attached to the urgent task; the task keeps its status.
      const task = snapshot.tasks.find((t) => t.id === action.taskId);
      if (!task) return false;
      const preset = presetByName(action.presetName);
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      const run = state.insertRun({
        chainId: chain.id,
        role: action.stage,
        taskId: task.id,
        presetName: preset.name,
        provider: preset.providerId,
        attempt: action.attempt,
        reason: urgentRunReason(action.stage, action.prefix, task.id),
      });
      const raised = task.comments.filter((c) => c.kind !== "system" && URGENT_LINE.test(c.body)).at(-1);
      const passedUp = task.comments.filter((c) => c.kind !== "system" && urgentToDirector(c.body) !== null).at(-1);
      const input = {
        chain: chain.id,
        skill: config.skills.lead,
        prefix: action.prefix,
        key: task.key,
        title: task.title,
        status: STATUS_LABELS[task.status],
        raised: raised?.body ?? "(комментарий «Срочно:» не найден — прочитай задачу)",
        passedUp: passedUp ? urgentToDirector(passedUp.body) : null,
      };
      const extra = action.stage === "director" ? urgentDirectorInstructions({ ...input, why: action.why.split("; ")[0]! }) : urgentProductInstructions(input);
      const directory = action.stage === "director" ? chain.director?.directory ?? null : null;
      const status = store.tasks.getTask(task.id)?.status;
      let started: { threadId: string; workspaceId: string | null };
      try {
        started = await delegate({ taskId: task.id, presetId: preset.id, extraInstructions: extra, ...(directory ? { forkWorkspaceDirectory: directory } : {}) });
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      } finally {
        // delegate moves Todo to In Progress; the urgent task keeps its status.
        if (status && store.tasks.getTask(task.id)?.status !== status) store.tasks.updateTask(task.id, { status });
      }
      const used = startedPreset(store, task.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(
        `Срочное ${task.key}: запущен ${action.stage === "director" ? "директор" : `продакт ${action.prefix}`} «${used.name}» (${used.providerId})${whyText(action.why, used, preset)}.`,
        undefined,
        { type: "launch", taskId: task.id },
      );
      return;
    }
    case "launchApprove": {
      // An acceptance (PLG-300): the director at once in its own folder (relay.json directorDirectory),
      // attached to the task; the task keeps its status. One launch per case and attempt.
      const task = snapshot.tasks.find((t) => t.id === action.taskId);
      if (!task) return false;
      const preset = presetByName(action.presetName);
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      if (!state.once(action.onceKey)) return false;
      const run = state.insertRun({
        chainId: chain.id,
        role: "director",
        taskId: task.id,
        presetName: preset.name,
        provider: preset.providerId,
        attempt: action.attempt,
        reason: approveRunReason(action.prefix, task.id, action.caseKey),
      });
      const extra = approveDirectorInstructions({
        chain: chain.id,
        prefix: action.prefix,
        key: task.key,
        title: task.title,
        status: STATUS_LABELS[task.status],
        what: action.what,
        detail: action.detail,
        epic: task.labels.includes(labelName(config, "epic")),
      });
      const directory = chain.director?.directory ?? null;
      const status = store.tasks.getTask(task.id)?.status;
      let started: { threadId: string; workspaceId: string | null };
      try {
        started = await delegate({ taskId: task.id, presetId: preset.id, extraInstructions: extra, ...(directory ? { forkWorkspaceDirectory: directory } : {}) });
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      } finally {
        // delegate moves Todo to In Progress; the task keeps its status.
        if (status && store.tasks.getTask(task.id)?.status !== status) store.tasks.updateTask(task.id, { status });
      }
      const used = startedPreset(store, task.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(
        `Запущен директор «${used.name}» (${used.providerId}) на приёмку ${task.key}: ${action.what}${whyText(action.why, used, preset)}.`,
        undefined,
        { type: "launch", taskId: task.id },
      );
      return;
    }
    case "adoptContinuation":
      return adoptContinuation(action, ctx, journal);
    case "attachContinuation":
      return attachContinuation(action, ctx, journal);
    case "archiveCard":
      return archiveCard(action, ctx, journal);
    case "archiveAgent": {
      await paseo.agents.ref(action.agentId).archive();
      const finished = action.runId ? state.getRun(action.runId) : null;
      if (finished?.reviewCopy) {
        // The reviewer's own copy: its workspace and the worktrees go away with it (§14.1).
        if (finished.workspaceId) await paseo.workspaces.archive(finished.workspaceId).catch(() => null);
        await cleanReviewCopy(state, finished);
        return;
      }
      if (!action.archiveOwnWorkspace || !action.workspaceId) return;
      // Another agent still in it, or a task thread of another task: keep it.
      const others = (await liveAgentsIn(paseo, action.workspaceId)) ?? [...snapshot.live.values()].filter((a) => a.workspaceId === action.workspaceId);
      if (others.some((a) => a.id !== action.agentId)) return;
      const ws = await workspaceDirectory(paseo, action.workspaceId);
      if (!ws || ws.archived) return;
      if (!ws.kind || !LOCAL_WORKSPACE_KINDS.has(ws.kind)) {
        journal(`Рабочее место ${action.workspaceId} (${ws.kind ?? "?"}) не архивировано: worktree уходит в архив закрытых задач (relay.json «archive», PLG-159) — после проверки ветки.`, `ws-skip:${action.workspaceId}`, { type: "archive" });
        return;
      }
      const result = await paseo.workspaces.archive(action.workspaceId);
      if (result.error) journal(`Рабочее место ${action.workspaceId} не архивировано: ${result.error}`, `ws-error:${action.workspaceId}`, { type: "archive" });
      return;
    }
  }
}

// «; в проекте одновременно: DST — 1»: the limits of relay.json projectLimits (PLG-94), so the
// handoff knows why a task of that project waits.
function projectLimitsText(chain: ChainConfig): string {
  const entries = Object.entries(chain.projectLimits ?? {});
  return entries.length === 0 ? "" : `; в проекте одновременно: ${entries.map(([prefix, limit]) => `${prefix.toUpperCase()} — ${limit.executors}`).join(", ")}`;
}

// ZeroSub carried a failed executor's session on in a new agent (PLG-94, continuation.ts): the
// continuation gets a run of its own and becomes a session of the card, like an agent the relay
// started — seen on the card, nudged by Tasks when it falls silent, gone with the card. The failed
// run keeps its facts; the task does not go back to Todo with a retry into the same folder.
// A reviewer's continuation (PLG-95) works in the failed reviewer's copy: the copy and the head
// that guards it pass to the new run, so the copy goes away with the check and not before it.
async function adoptContinuation(action: Extract<Action, { kind: "adoptContinuation" }>, ctx: ActContext, journal: Journal): Promise<boolean | void> {
  const { store, domain, paseo, state, chain, snapshot } = ctx;
  const current = store.tasks.getTask(action.taskId);
  const agent = snapshot.live.get(action.agentId);
  // Gone before the pass got to it: the next pass looks again.
  if (!current || !agent) return false;
  const reviewer = action.role === "reviewer";
  const worker = action.role === "executor" || reviewer;
  const before = state.getRun(action.ofRunId);
  const run = state.insertRun({
    chainId: chain.id,
    role: action.role,
    taskId: current.id,
    agentId: agent.id,
    workspaceId: action.workspaceId,
    presetName: action.presetName,
    provider: agent.provider ?? null,
    attempt: action.attempt,
    // The product, the lead, the director, the handoff (PLG-136): the reason says which turn it is.
    reason: worker ? `continuation:${action.ofRunId}` : (action.reason ?? null),
    // The work began when ZeroSub started the agent, before the relay knew of it: what it wrote
    // in the task since then is its report's to take.
    ...(agent.createdAt ? { startedAt: agent.createdAt } : {}),
    ...(reviewer ? { headBefore: before?.headBefore ?? null, headRef: before?.headRef ?? null } : {}),
  });
  if (action.turn) state.setRunTurn(run.id, action.turn);
  // The reports the failed handoff was given are the continuation's now, as a retry's would be.
  if (action.role === "handoff") state.moveHandedOff(action.ofRunId, run.id);
  if (reviewer && before?.reviewCopy) {
    state.setReviewCopy(run.id, before.reviewCopy);
    state.setReviewCopy(before.id, null);
  }
  try {
    await domain.taskThreadsAttach({ taskId: current.id, threadId: agent.id }, paseo);
  } catch (error) {
    journal(`${current.key}: продолжение (${agentLabel(agent)}) не привязалось к задаче — ${(error as Error).message}`, undefined, { type: "error", taskId: current.id });
  }
  // The task was back in Todo with its retry when the continuation showed: the retry has nothing left to do.
  if (action.back) state.takeResume(current.id);
  const from = before?.agentId?.slice(0, 8) ?? "?";
  journal(
    reviewer
      ? `${current.key}: продолжение сбойной сессии — ${agentLabel(agent)} продолжает проверяющего ${from} в его копии; это та же проверка, вердикт — от продолжения, повтор не запускается.`
      : worker
        ? `${current.key}: продолжение сбойной сессии — ${agentLabel(agent)} продолжает исполнителя ${from} в том же рабочем месте; задача ${action.back ? "снова в работе" : "не возвращается в Todo"}, повтор не запускается.`
        : `${current.key}: продолжение сбойной сессии — ${agentLabel(agent)} продолжает ${roleWho(action.role, action.reason ?? null, "genitive")} ${from}; это тот же ход, ${action.role === "handoff" ? "строка «Первой:» — от продолжения" : "ответ — от продолжения"}, повтор не запускается.`,
    undefined,
    { type: "launch", taskId: current.id },
  );
  return;
}


// ZeroSub carried on an agent of the card the relay did not start (PLG-95): the continuation becomes
// a session of the card, so it is counted as work on the task like the agent it carries on. No run:
// the relay did not start that work and does not read its report.
async function attachContinuation(action: Extract<Action, { kind: "attachContinuation" }>, ctx: ActContext, journal: Journal): Promise<boolean | void> {
  const { store, domain, paseo, snapshot } = ctx;
  const current = store.tasks.getTask(action.taskId);
  const agent = snapshot.live.get(action.agentId);
  if (!current || !agent) return false;
  try {
    await domain.taskThreadsAttach({ taskId: current.id, threadId: agent.id }, paseo);
  } catch (error) {
    journal(`${current.key}: продолжение (${agentLabel(agent)}) не привязалось к задаче — ${(error as Error).message}`, undefined, { type: "error", taskId: current.id });
  }
  return;
}

// The executor's reports on the task, oldest first, the one the reviewer is pointed at last:
// where findReviewTargets looks for repositories and commits (PLG-28).
export function executorReports(store: TasksApiStore, state: RelayState, taskId: string, reportCommentId: string | null): string {
  const ids = state.listRunsForTask(taskId).filter((r) => r.role === "executor" && r.reportCommentId).map((r) => r.reportCommentId!);
  if (reportCommentId) ids.push(reportCommentId);
  const bodies = [...new Set(ids)].map((id) => store.tasks.getComment(id)?.body ?? "").filter(Boolean);
  if (bodies.length > 0) return bodies.join("\n\n");
  // No report recorded: the last agent comment that is not the relay's.
  const last = store.tasks.listComments(taskId).filter((c) => c.kind === "agent" && c.authorName !== RELAY_AUTHOR).at(-1);
  return last?.body ?? "";
}

// Removes a finished reviewer's copy (its worktrees) and forgets it.
export async function cleanReviewCopy(state: RelayState, run: RelayRun): Promise<void> {
  if (!run.reviewCopy) return;
  try {
    await removeReviewCopy(JSON.parse(run.reviewCopy) as ReviewCopy);
  } catch {
    // A broken record: nothing to remove.
  }
  state.setReviewCopy(run.id, null);
}

// Why this preset (choosePreset) and, when delegate swapped it by quota, that too.
function whyText(why: string | undefined, used: Preset, asked: Preset): string {
  const parts = [why, used.id !== asked.id ? `вместо «${asked.name}» по квоте` : null].filter(Boolean);
  return parts.length > 0 ? ` — ${parts.join("; ")}` : "";
}

const WORKING_STATUSES = new Set(["running", "initializing"]);

// A finished card: archive its idle agents and its local workspace. Someone still at
// work there → try again on a later pass. A worktree waits for the branch check (stage 3).
async function archiveCard(action: Extract<Action, { kind: "archiveCard" }>, ctx: ActContext, journal: Journal): Promise<boolean> {
  const { paseo, state, snapshot } = ctx;
  let archived = false;
  for (const workspaceId of action.workspaceIds) {
    const doneKey = `card-archived:${workspaceId}`;
    if (state.seen(doneKey)) continue;
    const ws = await describeWorkspace(paseo, workspaceId);
    if (!ws || ws.archived) {
      state.once(doneKey);
      continue;
    }
    // Fresh list right before archiving: anyone alive in it who is not this card's idle agent keeps it.
    const inside = (await liveAgentsIn(paseo, workspaceId)) ?? [...snapshot.live.values()].filter((a) => a.workspaceId === workspaceId);
    if (inside.some((a) => WORKING_STATUSES.has(a.status) || a.pendingPermissionIds.length > 0)) continue;
    const strangers = inside.filter((a) => !action.agentIds.includes(a.id));
    if (strangers.length > 0) {
      journal(`Рабочее место ${workspaceId} не архивировано: в нём есть агент не этой карточки (${strangers.map((a) => a.id.slice(0, 8)).join(", ")}).`, `ws-strangers:${workspaceId}`, { type: "archive", taskId: action.taskId });
      continue;
    }
    if (!ws.kind || !LOCAL_WORKSPACE_KINDS.has(ws.kind)) {
      journal(`Рабочее место ${workspaceId} (${ws.kind ?? "?"}) не архивировано: worktree уходит в архив закрытых задач (relay.json «archive», PLG-159) — после проверки ветки.`, `ws-skip:${workspaceId}`, { type: "archive", taskId: action.taskId });
      state.once(doneKey);
      continue;
    }
    for (const agent of inside) await paseo.agents.ref(agent.id).archive().catch(() => undefined);
    const result = await paseo.workspaces.archive(workspaceId);
    if (result.error) {
      journal(`Рабочее место ${workspaceId} не архивировано: ${result.error}`, `ws-error:${workspaceId}`, { type: "archive", taskId: action.taskId });
      continue;
    }
    state.once(doneKey);
    archived = true;
  }
  return archived;
}

// Agents not archived in a workspace, read now (null: the list could not be read).
async function liveAgentsIn(paseo: PaseoApi, workspaceId: string) {
  try {
    return [...(await loadLiveAgents(paseo)).values()].filter((a) => a.workspaceId === workspaceId);
  } catch {
    return null;
  }
}

function startedPreset(store: TasksApiStore, taskId: string, threadId: string): Preset | undefined {
  const thread = store.tasks.listTaskThreads(taskId).find((t) => t.threadId === threadId);
  return thread?.presetName ? store.tasks.listPresets().find((p) => p.name === thread.presetName) : undefined;
}

const LABEL_COLOR = "gray";

// Labels are per project upstream: create the relay's labels where they are missing.
export function ensureLabels(store: TasksApiStore, projectId: string, config: RelayConfig, keys: readonly LabelKey[]): Map<LabelKey, string> {
  const existing = store.tasks.listLabels(projectId);
  const out = new Map<LabelKey, string>();
  for (const key of new Set(keys)) {
    const name = labelName(config, key);
    const found = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
    out.set(key, found ? found.id : store.tasks.createLabel({ projectId, name, color: LABEL_COLOR }).id);
  }
  return out;
}
