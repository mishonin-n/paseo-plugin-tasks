// Gathers the facts for one chain: board, live agents, relay state (§3, §6).
import { statSync } from "node:fs";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TasksApiStore } from "../domain";
import { blocksByTask } from "../fork/deps";
import { quietReasonOf } from "../fork/leases";
import type { Project, Task } from "../types";
import { readZerosubRoom, type ZerosubRoomAccount } from "../zerosub-usage";
import { labelName, type ChainConfig, type RelayConfig } from "./config";
import { CONTINUED_FROM_LABEL } from "./continuation";
import type { ChainSnapshot, LiveAgent, PresetView, TaskView } from "./model";
import type { RelayRun, RelayState } from "./state";
import { describePermission, type RawPermission } from "./permission";
import { ownerZoneHeldLine } from "./prompts";
import { chainTimeZone, dayKey } from "./time";

type PaseoApi = PluginHandlerContext["paseo"];

type RawAgent = {
  id: string;
  status: string;
  provider?: string | null;
  workspaceId?: string | null;
  updatedAt: string;
  createdAt?: string;
  lastError?: string | null;
  title?: string | null;
  labels?: Record<string, unknown> | null;
  archivedAt?: string | null;
  pendingPermissions?: readonly RawPermission[] | null;
};

function toLive(agent: RawAgent): LiveAgent {
  // The label that says this agent carries another one's session on (PLG-94): without it the relay
  // cannot tell a continuation from any other agent of the workspace.
  const continuedFrom = agent.labels?.[CONTINUED_FROM_LABEL];
  const pending = (agent.pendingPermissions ?? []).map((p, i) => ({ id: p.id ?? `${agent.id}:${i}`, what: describePermission(p) }));
  return {
    id: agent.id,
    status: agent.status,
    pendingPermissionIds: pending.map((p) => p.id),
    pendingPermissionWhat: Object.fromEntries(pending.map((p) => [p.id, p.what])),
    provider: agent.provider ?? null,
    workspaceId: agent.workspaceId ?? null,
    updatedAt: agent.updatedAt,
    continuedFrom: typeof continuedFrom === "string" && continuedFrom ? continuedFrom : null,
    createdAt: agent.createdAt,
    lastError: agent.lastError ?? null,
    title: agent.title ?? null,
  };
}

const PAGE = 200;

// Every page of the agent list; archived and closed agents count as gone.
export async function loadLiveAgents(paseo: PaseoApi): Promise<Map<string, LiveAgent>> {
  const live = new Map<string, LiveAgent>();
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const result = await paseo.agents.list(cursor ? { page: { limit: PAGE, cursor } } : { page: { limit: PAGE } });
    for (const entry of result.entries) {
      const agent = entry.agent as RawAgent;
      if (!agent.archivedAt && agent.status !== "closed") live.set(agent.id, toLive(agent));
    }
    const info = result.pageInfo as { hasMore?: boolean; nextCursor?: string | null } | undefined;
    if (!info?.hasMore || !info.nextCursor) break;
    cursor = info.nextCursor;
  }
  return live;
}

// An agent of an open run missing from the list is asked for directly before
// the run is taken as ended: a gap in the list must not free its slot.
export async function confirmRunAgents(paseo: PaseoApi, live: Map<string, LiveAgent>, agentIds: readonly string[]): Promise<void> {
  for (const id of agentIds) {
    if (live.has(id)) continue;
    try {
      const found = (await paseo.agents.ref(id).refresh())?.agent as RawAgent | undefined;
      if (found && !found.archivedAt && found.status !== "closed") live.set(id, toLive(found));
    } catch {
      // Unknown agent: it is gone.
    }
  }
}

// A launch interrupted by a restart: the run was written, the agent was created and
// attached to the task, but its id never reached the run. Adopt that agent instead of
// taking the run as ended, or a second agent would start for the same step.
export function adoptOrphanRuns(store: TasksApiStore, state: RelayState): number {
  const open = state.listOpenRuns();
  const known = new Set(open.map((r) => r.agentId).filter(Boolean));
  let adopted = 0;
  for (const run of open) {
    if (run.agentId) continue;
    for (const r of state.listRunsForTask(run.taskId)) if (r.agentId) known.add(r.agentId);
    const thread = store.tasks
      .listTaskThreads(run.taskId)
      .filter((t) => !known.has(t.threadId) && t.attachedAt >= run.startedAt)
      .sort((a, b) => a.attachedAt.localeCompare(b.attachedAt))[0];
    if (!thread) continue;
    known.add(thread.threadId);
    state.setRunAgent(run.id, { agentId: thread.threadId, workspaceId: thread.workspaceId, provider: run.provider, presetName: thread.presetName || run.presetName });
    adopted += 1;
  }
  return adopted;
}

export function chainProjects(store: TasksApiStore, chain: ChainConfig): Project[] {
  const wanted = new Set(chain.projects.map((p) => p.toUpperCase()));
  return store.tasks.listProjects().filter((p) => wanted.has(p.prefix.toUpperCase()));
}

// Owner replies wake the chain (§10.3): tasks that wait on the owner carry their comments; an urgent
// task too — its «Срочно:» and «К директору: срочно» wake the product and the director (PLG-57).
const OWNER_WAIT_LABEL_KEYS = ["question", "owner", "approve", "urgent"] as const;

function taskView(store: TasksApiStore, task: Task, prefix: string, withComments: boolean, ownerLabels: readonly string[] = [], epicLabel = "epic"): TaskView {
  const labels = store.tasks.listLabelsForTask(task.id).map((l) => l.name);
  // An epic in In Review waits for its plan's approval: the plan is in the description (PLG-49);
  // an epic In Progress with nothing moving is read against its plan's owner zone (PLG-154).
  // An On Hold task may carry its «Вопрос:» there when it was created on hold (ladder.ts questionRemoved).
  // A Todo sub-task may wait for the owner's «да» on an item of his zone (PLG-153): its line is in the
  // description, his answer in its comments.
  // Any task in In Review: its «Готово, когда» says whether its check is costly (PLG-231, review-cost.ts).
  const subTodo = task.status === "todo" && Boolean(task.parentTaskId);
  const withDescription = task.status === "in_review" || (task.status === "in_progress" && labels.includes(epicLabel)) || task.status === "on_hold" || subTodo;
  const waitsForOwner = task.status === "on_hold" || labels.some((l) => ownerLabels.includes(l)) || (subTodo && ownerZoneHeldLine(task.description) !== null);
  // An epic carries its comments: the relay's hand-over («план одобрен», «правки») and its status
  // changes say which step its lead is on (PLG-85).
  withComments ||= waitsForOwner || labels.includes(epicLabel);
  return {
    id: task.id,
    key: task.key,
    prefix,
    title: task.title,
    status: task.status,
    priority: task.priority,
    position: task.position,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    labels,
    ...(withDescription ? { description: task.description ?? "" } : {}),
    parentId: task.parentTaskId ?? null,
    stopped: task.attention === "stopped",
    quietReason: task.status === "in_progress" ? quietReasonOf(store, task.id) : null,
    threads: store.tasks.listTaskThreads(task.id).map((t) => ({
      threadId: t.threadId,
      liveStatus: t.liveStatus,
      workspaceId: t.workspaceId ?? null,
      presetName: t.presetName ?? null,
      attachedAt: t.attachedAt,
    })),
    comments: withComments
      ? store.tasks.listComments(task.id).map((c) => ({
          id: c.id,
          kind: c.kind,
          authorName: c.authorName,
          threadId: c.threadId ?? null,
          body: c.body,
          createdAt: c.createdAt,
        }))
      : [],
  };
}

export function presetViews(store: TasksApiStore): PresetView[] {
  return store.tasks.listPresets().map((p) => ({ id: p.id, name: p.name, providerId: p.providerId, fallbackPresetIds: p.fallbackPresetIds, environmentKind: p.environmentKind }));
}

const WORKING = new Set(["running", "initializing"]);

// Agents at work on a set of projects that the relay did not start (§6, п. 16).
function foreignWorking(store: TasksApiStore, projects: readonly Project[], live: ReadonlyMap<string, LiveAgent>, relayAgents: ReadonlySet<string>, homeKey: string | null): number {
  const counted = new Set<string>();
  for (const project of projects) {
    for (const task of store.tasks.listTasks({ projectId: project.id })) {
      if (task.status === "done" || task.status === "canceled" || task.key === homeKey) continue;
      for (const thread of store.tasks.listTaskThreads(task.id)) {
        const agent = live.get(thread.threadId);
        if (!agent || relayAgents.has(agent.id)) continue;
        if (WORKING.has(agent.status) || agent.pendingPermissionIds.length > 0) counted.add(agent.id);
      }
    }
  }
  return counted.size;
}

export interface SnapshotInput {
  store: TasksApiStore;
  state: RelayState;
  config: RelayConfig;
  chain: ChainConfig;
  live: ReadonlyMap<string, LiveAgent>;
  now: number;
  // Current tip of what the reviewer must not change (executor's branch, §14.1).
  gitHead: (run: RelayRun) => Promise<string | null>;
  // ZeroSub's free accounts per provider (PLG-80); reads ZeroSub's files unless given.
  accountRoom?: (now: number) => Promise<Map<string, ZerosubRoomAccount[]> | null>;
  // When the relay started in this daemon (PLG-140, restart.ts).
  relayStartedAt?: string | null;
  // The agents of open runs alive on the relay's first pass after its start (restart.ts).
  aliveAtRelayStart?: ReadonlySet<string> | null;
}

export async function buildSnapshot(input: SnapshotInput): Promise<ChainSnapshot> {
  const { store, state, config, chain, live, now } = input;
  const projects = chainProjects(store, chain);
  const openRuns = state.listOpenRuns(chain.id);
  const openTaskIds = new Set(openRuns.map((r) => r.taskId));
  const homeKey = chain.homeTask.toUpperCase();
  // A task that waits for its lead (ask-lead, PLG-158) carries its comments too: the «Ведущему:» and the answer.
  const ownerLabels = [...OWNER_WAIT_LABEL_KEYS.map((key) => labelName(config, key)), labelName(config, "ask-lead")];

  const tasks: TaskView[] = [];
  // Waits until a time (PLG-35): read with the tasks, the decider takes them off when due.
  const waits = new Map(state.listWaits().map((w) => [w.taskId, { until: w.until, reason: w.reason }]));
  // Waits for other tasks (PLG-157, task_blocks): open blockers keep the task off the queue.
  const blocks = blocksByTask(store);
  for (const project of projects) {
    for (const task of store.tasks.listTasks({ projectId: project.id })) {
      // In Progress carries its comments: a task nobody works on any more is told by them (PLG-110, orphan.ts).
      const withComments = openTaskIds.has(task.id) || task.status === "in_review" || task.status === "in_progress" || task.key.toUpperCase() === homeKey;
      const view = taskView(store, task, project.prefix, withComments, ownerLabels, labelName(config, "epic"));
      const wait = waits.get(task.id);
      const block = blocks.get(task.id);
      tasks.push({
        ...view,
        ...(wait ? { wait } : {}),
        ...(block ? { blocks: { open: block.open.map((b) => ({ taskId: b.taskId, key: b.key, status: b.status })), lastResolution: block.lastResolution, resolvedAt: block.resolvedAt } } : {}),
      });
    }
  }
  let home = tasks.find((t) => t.key.toUpperCase() === homeKey) ?? null;
  if (!home) {
    // The home task may live outside the chain's projects.
    const found = store.tasks.getTaskByKey(chain.homeTask);
    const project = found ? store.tasks.getProject(found.projectId) : undefined;
    if (found && project) home = taskView(store, found, project.prefix, true);
  }
  // Tasks of open runs outside the chain's projects (moved away) still need facts.
  for (const run of openRuns) {
    if (tasks.some((t) => t.id === run.taskId) || home?.id === run.taskId) continue;
    const task = store.tasks.getTask(run.taskId);
    const project = task ? store.tasks.getProject(task.projectId) : undefined;
    if (task && project) tasks.push(taskView(store, task, project.prefix, true));
  }
  if (home && !tasks.some((t) => t.id === home!.id)) tasks.push(home);

  const tz = chainTimeZone(chain);
  const today = dayKey(now, tz);
  const runsToday = state.listRunsSince(chain.id, new Date(now - 2 * 24 * 3600_000).toISOString()).filter((r) => dayKey(r.startedAt, tz) === today);
  const taskRuns = new Map(tasks.map((t) => [t.id, state.listRunsForTask(t.id).filter((r) => r.endedAt !== null)]));

  // maxAgents: everything at work on the other chains' projects.
  const otherChains = config.chains.filter((c) => c.id !== chain.id && c.enabled);
  const allOpen = state.listOpenRuns();
  const relayAgents = new Set(allOpen.map((r) => r.agentId).filter((id): id is string => Boolean(id)));
  let boardWorkingElsewhere = allOpen.filter((r) => r.chainId !== chain.id && otherChains.some((c) => c.id === r.chainId)).length;
  for (const other of otherChains) {
    boardWorkingElsewhere += foreignWorking(store, chainProjects(store, other), live, relayAgents, other.homeTask.toUpperCase());
  }

  let planMtime: number | null = null;
  if (chain.planFile) {
    try {
      planMtime = statSync(chain.planFile).mtimeMs;
    } catch {
      planMtime = null;
    }
  }

  const reviewHeads = new Map<string, string | null>();
  for (const run of openRuns) {
    if (run.role === "reviewer" && run.headBefore) {
      reviewHeads.set(run.id, await input.gitHead(run).catch(() => null));
    }
  }

  return {
    now,
    config,
    chain,
    state: state.getChainState(chain.id),
    tasks,
    home,
    live,
    openRuns,
    runsToday,
    taskRuns,
    resumes: state.listResumes(),
    unhandedReports: state.listUnhandedReports(chain.id),
    boardWorkingElsewhere,
    planMtime,
    inboxTriaged: new Set(
      tasks.filter((t) => chain.inbox && t.prefix.toUpperCase() === chain.inbox.toUpperCase() && state.seen(`inbox:${t.id}`)).map((t) => t.id),
    ),
    presets: presetViews(store),
    reviewHeads,
    dryRun: chain.mode === "dry-run",
    accountRoom: await (input.accountRoom ?? readZerosubRoom)(now).catch(() => null),
    relayStartedAt: input.relayStartedAt ?? null,
    aliveAtRelayStart: input.aliveAtRelayStart ?? null,
  };
}
