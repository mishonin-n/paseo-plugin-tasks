// Facts the pure decider works with, and the actions it returns.
import type { ZerosubRoomAccount } from "../zerosub-usage";
import type { TaskPriority, TaskStatus } from "../../shared/constants";
import type { ChainConfig, LabelKey, RelayConfig } from "./config";
import type { LeadItem } from "./epic-run";
import type { LeadPhase } from "./ladder";
import type { ChainState, EventType, RelayRun, ResumeRow, RunOutcome, TurnOutcome } from "./state";

export interface CommentView {
  id: string;
  kind: "user" | "agent" | "system";
  authorName: string;
  threadId: string | null;
  body: string;
  createdAt: string;
}

export interface ThreadView {
  threadId: string;
  liveStatus: string;
  workspaceId: string | null;
  presetName: string | null;
  attachedAt: string;
}

export interface TaskView {
  id: string;
  key: string;
  prefix: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  position: number;
  createdAt: string;
  updatedAt: string;
  labels: string[];
  // An epic In Progress: its plan (PLG-49, PLG-154); any task in In Review (an epic: its plan; every task:
  // its «Готово, когда» for costlyReview, PLG-231) or On Hold.
  description?: string;
  // The epic this task is a sub-task of (PLG-154); absent or null: a top-level task.
  parentId?: string | null;
  stopped: boolean;
  // Why an In Progress task is quiet and not silent (PLG-199, tasks.quiet_reason): 'lease-wait' — its agent waits in a lease queue.
  quietReason?: string | null;
  // Waits in Todo with `waiting` until this time (PLG-35, relay_waits); absent: no such wait.
  wait?: { until: string; reason: string | null } | null;
  // Waits for other tasks (PLG-157, task_blocks, server/fork/deps.ts): open blockers, and how the last
  // wait ended (when it was done/canceled/removed/unblocked); absent: the task never waited for one.
  blocks?: { open: { taskId: string; key: string; status: TaskStatus | null }[]; lastResolution: string | null; resolvedAt: string | null } | null;
  threads: ThreadView[];
  comments: CommentView[];
}

export interface LiveAgent {
  id: string;
  status: string;
  pendingPermissionIds: string[];
  // What each waiting request asks for, by id (permission.ts, PLG-141); absent: not known.
  pendingPermissionWhat?: Record<string, string>;
  provider: string | null;
  workspaceId: string | null;
  updatedAt: string;
  // ZeroSub carried another agent's session on in this one: that agent's id (its only link to the
  // task — continuation.ts, PLG-94). null or absent: the agent's session is its own.
  continuedFrom?: string | null;
  createdAt?: string;
  lastError?: string | null;
  title?: string | null;
}

export interface PresetView {
  id: string;
  name: string;
  providerId: string;
  fallbackPresetIds: string[];
  // "new-worktree": every agent in its own worktree; otherwise the project's shared folder.
  environmentKind?: string;
}

export interface ChainSnapshot {
  now: number;
  config: RelayConfig;
  chain: ChainConfig;
  state: ChainState;
  tasks: TaskView[];
  home: TaskView | null;
  live: ReadonlyMap<string, LiveAgent>;
  openRuns: RelayRun[];
  // Runs of this chain started since the start of today (chain time zone).
  runsToday: RelayRun[];
  // All relay runs of the chain's tasks, for review history and rework counts.
  taskRuns: ReadonlyMap<string, RelayRun[]>;
  resumes: ResumeRow[];
  unhandedReports: RelayRun[];
  // Agents at work on other chains' tasks (open runs + other agents), for maxAgents.
  boardWorkingElsewhere: number;
  planMtime: number | null;
  // Inbox cards the handoff has already looked at (chain.inbox).
  inboxTriaged: ReadonlySet<string>;
  presets: PresetView[];
  // Current HEAD of the executor workspace, per open reviewer run.
  reviewHeads: ReadonlyMap<string, string | null>;
  // Journal lines already written today in dry-run, so they are not repeated.
  dryRun: boolean;
  // ZeroSub's free accounts per provider (PLG-80, zerosub-usage.ts zerosubRoom); null: not known.
  accountRoom?: ReadonlyMap<string, readonly ZerosubRoomAccount[]> | null;
  // When the relay started in this daemon (PLG-140, restart.ts): a run opened before it whose agent is gone was closed with the daemon.
  relayStartedAt?: string | null;
  // The agents of open runs alive on the relay's first pass after that start (restart.ts); null: no pass yet.
  aliveAtRelayStart?: ReadonlySet<string> | null;
}

export type LaunchKind = "executor" | "reviewer" | "handoff" | "product";

export type Action =
  | { kind: "closeRun"; runId: string; outcome: RunOutcome; detail?: string; reportCommentId?: string | null; suggestion?: string | null }
  | {
      kind: "launchExecutor";
      taskId: string;
      presetName: string;
      attempt: number;
      reason: "queue" | "retry" | "resume";
      why?: string;
      retryError?: string | null;
      resume?: ResumeRow | null;
      urgent: boolean;
    }
  | { kind: "launchReviewer"; taskId: string; presetName: string; why?: string; attempt: number; round: number; executorWorkspaceId: string | null; reportCommentId: string | null }
  | {
      kind: "launchHandoff";
      presetName: string;
      why?: string;
      attempt: number;
      reportRunIds: string[];
      planMtime: number | null;
      retryOfRunId?: string;
      // Todo below todoMin: the handoff refills from Backlog (§19b).
      refill?: { todo: number; min: number; held?: string[] } | null;
      // Inbox cards to sort into their projects (chain.inbox).
      inbox?: string[];
      // Owner comments to read (comment ids) and the newest one's time, the next cursor (§10.3).
      ownerReplies?: string[];
      ownerSeen?: string;
      // The plan file changed since the last handoff (PLG-66: every launch says why in the feed).
      planChanged?: boolean;
    }
  // The product of a direction answers questions from below (PLG-49); the run sits on the first task.
  | { kind: "launchProduct"; prefix: string; presetName: string; why?: string; attempt: number; taskIds: string[] }
  // Urgent from below (PLG-57): the product of the task's project, or the director, at once on one task.
  | { kind: "launchUrgent"; stage: "product" | "director"; taskId: string; prefix: string; presetName: string; why: string; attempt: number }
  // An acceptance (PLG-300): the director at once on one case — the reviewer's verdict «приёмка владельца»,
  // an epic plan for approval, the lead's «Вопрос: директору — приёмка эпика». One launch per case and attempt (onceKey).
  | { kind: "launchApprove"; taskId: string; prefix: string; presetName: string; caseKey: string; what: string; detail: string | null; why: string; attempt: number; onceKey: string }
  // The lead of an epic (PLG-85): the product of the epic's project on the epic, for its plan or slicing;
  // after slicing (PLG-158) for what the epic owes it (items), the final step, or the wrap before its
  // replacement. `agentId`: the lead's session of the last turn goes on (a new run on it, the prompt
  // sent), instead of a new session; `turns`: turns that session made so far; `successor`: a new
  // session after an earlier lead of the running phase (replaced, closed, failed).
  | {
      kind: "launchLead";
      taskId: string;
      prefix: string;
      phase: LeadPhase;
      presetName: string;
      why: string;
      attempt: number;
      items?: LeadItem[];
      agentId?: string | null;
      turns?: number;
      successor?: boolean;
      maxTurns?: number;
    }
  // ZeroSub carried a failed executor's or reviewer's session on in a new agent (PLG-94, PLG-95): that
  // agent gets a run of its own in the same role (the failed one keeps its facts; a reviewer's copy and
  // the head it guards pass to the new run) and is attached to the task like an agent the relay
  // started. `turn`: what the continuation's last turn did, read from the agent (no run kept it).
  // `back`: the task was already returned to Todo with its retry — it goes back In Progress, the retry waits.
  // The product, the lead of an epic, the director and the handoff (PLG-136): the new run takes the
  // role and the `reason` of the failed one (product:…, lead:…, urgent:…, handoff:plan;owner=…) — the decider
  // reads the role's turn from them; the handoff's reports pass to it as to a retry.
  | {
      kind: "adoptContinuation";
      role: "executor" | "reviewer" | "handoff" | "product" | "director";
      reason?: string | null;
      taskId: string;
      agentId: string;
      ofRunId: string;
      attempt: number;
      presetName: string | null;
      workspaceId: string | null;
      turn: { lastTurn: TurnOutcome; lastTurnAt: string | null; lastError: string | null } | null;
      back?: boolean;
    }
  // ZeroSub carried on the session of an agent of the card the relay did not start (by hand, the
  // Telegram bridge; PLG-95): the continuation becomes a session of the card too — work on the task.
  | { kind: "attachContinuation"; taskId: string; agentId: string; ofAgentId: string }
  | { kind: "send"; agentId: string; text: string; onceKey: string; nudgeTaskId?: string; nudgeRunId?: string; nudgeTurns?: number }
  // channel "decision": the owner must decide, sent batched; "digest": automation trouble, daily digest.
  // holdMinutes: counts only while re-emitted for that long (a permission still hanging).
  | { kind: "notify"; channel?: "decision" | "digest"; taskKey: string; message: string; onceKey: string; holdMinutes?: number }
  | { kind: "comment"; taskId: string; body: string; onceKey?: string }
  | { kind: "setStatus"; taskId: string; status?: TaskStatus; addLabels?: LabelKey[]; removeLabels?: LabelKey[] }
  | { kind: "putResume"; resume: Omit<ResumeRow, "createdAt"> }
  // The wait until a time is over or gone (PLG-35): its row in relay_waits goes.
  | { kind: "clearWait"; taskId: string }
  | { kind: "ownerAcceptance"; taskId: string; reason: string }
  // runId null: a session of no open run — one in error on a task nobody works on (PLG-110), its task in taskId.
  | { kind: "archiveAgent"; runId: string | null; taskId?: string; agentId: string; workspaceId: string | null; archiveOwnWorkspace: boolean }
  // A Done/Canceled card: its idle agents and its workspace go to the archive (local now, worktree in stage 3).
  | { kind: "archiveCard"; taskId: string; workspaceIds: string[]; agentIds: string[] }
  | { kind: "chainState"; patch: Partial<Omit<ChainState, "chainId">> }
  // What the pass saw, for `relay status` and the board button; act does nothing with it.
  | { kind: "summary"; paused: boolean; asleep: boolean; working: number; queued: number; blocked: ("paused" | "hours" | "launches" | "maxAgents")[] }
  // A journal line is also an event of the feed (§19c): type, task and who decided.
  | { kind: "journal"; text: string; onceKey?: string; event?: EventType; taskId?: string; actor?: string };
