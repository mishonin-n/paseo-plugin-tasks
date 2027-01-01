// Fork (FORK.md): the archive of closed tasks and their workspaces (PLG-159, design §17, §20 п. 50–58).
// Once every `intervalMinutes` (15) the relay's process looks at the whole board: a Done/Canceled task
// closed longer than `afterDays` gets its agents and all its workspaces archived and is hidden
// (`tasks.archived_at`, `paseo-tasks list --archived`), not deleted. Workspaces of no task go after
// `untrackedAfterDays` without activity, local ones only. `mode: "dry-run"` (the default of the section)
// only writes the list — `archive-plan.json` beside relay.json, `paseo-tasks relay archive` — what would go
// and what stays and why; `live` does it. No section in relay.json: the archive is off.
//
// `archiveTaskWorkspace` is the one place that archives a workspace of a task: «влить и закрыть»
// (PLG-161) calls it too. A worktree goes only when its branch is in a base branch and nothing is
// uncommitted or untracked in it: Paseo removes a worktree's folder with the workspace, and a plugin's
// archive call may skip Paseo's own checks. `paseo.workspaces.archive` is never forced: a refusal
// keeps the workspace, with Paseo's words as the reason.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { TasksApiStore } from "../domain";
import { readRelayConfig, type RelayConfig } from "../relay/config";
import type { RelayState } from "../relay/state";
import { taskBaseBranch } from "./task-base";

type PaseoApi = PluginHandlerContext["paseo"];

export const ARCHIVE_PLAN_FILE = "archive-plan.json";
export const ARCHIVE_AUTHOR = "Архив";
const DAY_MS = 86_400_000;
// Workspaces Paseo keeps the files of on archive.
export const LOCAL_WORKSPACE_KINDS = new Set(["directory", "local_checkout"]);
const WORKING_STATUSES = new Set(["running", "initializing"]);
const CLOSED_STATUSES = new Set(["done", "canceled"]);

const archiveSchema = z.object({
  mode: z.enum(["off", "dry-run", "live"]).default("dry-run"),
  // A Done/Canceled task untouched this long is archived.
  afterDays: z.number().min(0).default(3),
  // A workspace of no task (scheduled runs, one-off sessions), local only, without activity this long.
  untrackedAfterDays: z.number().min(0).default(7),
  // Folders whose workspaces of no task stay whatever their age (the owner's own chats): a path and all below it.
  untrackedKeepDirs: z.array(z.string().min(1)).default([]),
  intervalMinutes: z.number().min(1).default(15),
  // A worktree's branch counts as merged when it is in one of these (local or origin/), in the base
  // the relay recorded for the task, or in the repository's origin/HEAD.
  baseBranches: z.array(z.string().min(1)).default(["main", "master"]),
  // Shared branches of a project, by its prefix (PLG-290): Dostato takes what is accepted into
  // `integration/android`, not master. Besides these: the task's own «База:» line and the relay's record.
  projectBases: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
  // Branches that never count as a base, whatever names them (PLG-290): `*` stands for any characters.
  // A stand's `integration/dev-*` gathers branches not accepted yet, so being in it is not being merged.
  notBases: z.array(z.string().min(1)).default([]),
  // At most so many workspaces archived in one live pass; the rest go on the next one.
  maxPerPass: z.number().int().min(1).default(40),
  // PLG-319: a task gone Done/Canceled has its agents and workspaces archived at once (checked every
  // `onCloseCheckSeconds`), by the same checks; `afterDays` hides the task and catches what stayed.
  onClose: z.boolean().default(true),
  onCloseCheckSeconds: z.number().int().min(5).default(30),
});

export type ArchiveSettings = z.infer<typeof archiveSchema>;

export type ArchiveSettingsResult = { status: "off" } | { status: "invalid"; error: string } | { status: "ok"; settings: ArchiveSettings };

export function archiveSettings(config: Pick<RelayConfig, "archive">): ArchiveSettingsResult {
  if (config.archive === undefined || config.archive === null) return { status: "off" };
  const parsed = archiveSchema.safeParse(config.archive);
  if (!parsed.success) {
    return { status: "invalid", error: parsed.error.issues.map((issue) => `archive.${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  return parsed.data.mode === "off" ? { status: "off" } : { status: "ok", settings: parsed.data };
}

// ── Facts from Paseo ───────────────────────────────────────────────────

export interface ArchiveAgent {
  id: string;
  status: string;
  workspaceId: string | null;
  updatedAt: string | null;
  pending: boolean;
  title: string | null;
}

export interface ArchiveWorkspaceInfo {
  id: string;
  kind: string | null;
  directory: string | null;
  projectRoot: string | null;
  branch: string | null;
  archived: boolean;
  pinned: boolean;
  activityAt: string | null;
  title: string | null;
}

type RawAgent = { id: string; status: string; workspaceId?: string | null; updatedAt?: string; archivedAt?: string | null; pendingPermissions?: readonly unknown[] | null; title?: string | null };
type RawWorkspace = {
  id?: string;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  workspaceKind?: string | null;
  worktreeSlug?: string | null;
  name?: string | null;
  title?: string | null;
  archivingAt?: string | null;
  archivedAt?: string | null;
  status?: string | null;
  pinnedAt?: string | null;
  activityAt?: string | null;
  statusEnteredAt?: string | null;
  gitRuntime?: { currentBranch?: string | null } | null;
};

const PAGE = 200;

// Every agent not archived, closed ones too: a closed agent of a task is archived with it.
export async function listAgents(paseo: PaseoApi): Promise<ArchiveAgent[]> {
  const out: ArchiveAgent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const result = await paseo.agents.list(cursor ? { page: { limit: PAGE, cursor } } : { page: { limit: PAGE } });
    for (const entry of result.entries) {
      const agent = entry.agent as RawAgent;
      if (agent.archivedAt) continue;
      out.push({
        id: agent.id,
        status: agent.status,
        workspaceId: agent.workspaceId ?? null,
        updatedAt: agent.updatedAt ?? null,
        pending: (agent.pendingPermissions ?? []).length > 0,
        title: agent.title ?? null,
      });
    }
    const info = result.pageInfo as { hasMore?: boolean; nextCursor?: string | null } | undefined;
    if (!info?.hasMore || !info.nextCursor) break;
    cursor = info.nextCursor;
  }
  return out;
}

function toWorkspace(id: string, ws: RawWorkspace): ArchiveWorkspaceInfo {
  const kind = ws.workspaceKind ?? null;
  return {
    id,
    kind,
    directory: ws.workspaceDirectory ?? ws.projectRootPath ?? null,
    projectRoot: ws.projectRootPath ?? null,
    branch: kind && !LOCAL_WORKSPACE_KINDS.has(kind) ? ws.gitRuntime?.currentBranch || ws.worktreeSlug || null : null,
    archived: Boolean(ws.archivingAt) || Boolean(ws.archivedAt) || ws.status === "archived",
    pinned: Boolean(ws.pinnedAt),
    activityAt: ws.activityAt ?? ws.statusEnteredAt ?? null,
    title: ws.title ?? ws.name ?? null,
  };
}

// Active workspaces (archived ones are not listed by Paseo).
export async function listWorkspaces(paseo: PaseoApi): Promise<ArchiveWorkspaceInfo[]> {
  const out: ArchiveWorkspaceInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const result = await paseo.workspaces.list(cursor ? { page: { limit: PAGE, cursor } } : { page: { limit: PAGE } });
    for (const entry of result.entries as RawWorkspace[]) if (entry.id) out.push(toWorkspace(entry.id, entry));
    const info = result.pageInfo as { hasMore?: boolean; nextCursor?: string | null } | undefined;
    if (!info?.hasMore || !info.nextCursor) break;
    cursor = info.nextCursor;
  }
  return out;
}

export async function readWorkspace(paseo: PaseoApi, workspaceId: string): Promise<ArchiveWorkspaceInfo | null> {
  try {
    const ws = (await paseo.workspaces.ref(workspaceId).refresh()) as RawWorkspace | null;
    return ws ? toWorkspace(workspaceId, ws) : null;
  } catch {
    return null;
  }
}

// ── Git ────────────────────────────────────────────────────────────────

export type Git = (dir: string, args: string[]) => Promise<string>;

export const runGit: Git = (dir, args) =>
  new Promise((resolve, reject) => {
    execFile("git", ["-C", dir, ...args], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}${stderr ? `: ${String(stderr).trim()}` : ""}`));
      else resolve(String(stdout));
    });
  });

function isDirectory(path: string | null): boolean {
  if (!path) return false;
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// `integration/dev-*` → a test of a short ref name (local or origin/).
export function branchPattern(patterns: readonly string[]): (ref: string) => boolean {
  const escape = (part: string) => part.replace(/[.+?^$|()[\]{}\\]/g, "\\$&");
  const res = patterns.map((p) => new RegExp("^" + p.replace(/^origin\//, "").split("*").map(escape).join(".*") + "$"));
  return (ref) => {
    const short = ref.replace(/^origin\//, "");
    return res.some((re) => re.test(short));
  };
}

// Why a worktree may not go, or null when it may: its branch is in a base branch and nothing is
// left uncommitted or untracked (ignored files are build output, they go with the folder).
// `notBases` never count, not even the repository's origin/HEAD (a stand's integration/dev-*, PLG-290).
export async function worktreeBlock(ws: Pick<ArchiveWorkspaceInfo, "directory" | "branch">, bases: readonly string[], git: Git, notBases: readonly string[] = []): Promise<string | null> {
  const dir = ws.directory;
  // The executor removed the worktree after merging (PLG-68): nothing is left to lose.
  if (!isDirectory(dir)) return null;
  let status: string;
  try {
    status = await git(dir!, ["status", "--porcelain", "--untracked-files=all"]);
  } catch (error) {
    return `git status не прочитан: ${(error as Error).message.split("\n")[0]}`;
  }
  const dirty = status.split("\n").filter((line) => line.trim()).length;
  if (dirty > 0) return `есть незакоммиченное или неотслеженное: ${dirty} файл(ов)`;
  let head: string;
  try {
    head = (await git(dir!, ["rev-parse", "HEAD"])).trim();
  } catch (error) {
    return `HEAD не прочитан: ${(error as Error).message.split("\n")[0]}`;
  }
  const candidates = new Set<string>();
  for (const base of bases) {
    const short = base.replace(/^origin\//, "");
    candidates.add(short);
    candidates.add(`origin/${short}`);
  }
  const originHead = (await git(dir!, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")).trim();
  if (originHead) candidates.add(originHead);
  const branch = ws.branch ?? ((await git(dir!, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "")).trim() || null);
  const notBase = branchPattern(notBases);
  const tried: string[] = [];
  for (const ref of candidates) {
    // The branch itself and its own copy on origin are no base.
    if (branch && (ref === branch || ref === `origin/${branch}`)) continue;
    if (notBase(ref)) continue;
    const exists = await git(dir!, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).then(() => true, () => false);
    if (!exists) continue;
    tried.push(ref);
    const merged = await git(dir!, ["merge-base", "--is-ancestor", head, ref]).then(() => true, () => false);
    if (merged) return null;
  }
  if (tried.length === 0) return `не найдена базовая ветка (${[...candidates].filter((ref) => !notBase(ref)).join(", ") || "нет"})`;
  // Merged only into a stand: named, so the project's product decides — merge, drop or keep (PLG-290).
  let stands: string[] = [];
  if (notBases.length > 0) {
    const refs = await git(dir!, ["for-each-ref", "--contains", head, "--format=%(refname:short)", "refs/heads", "refs/remotes/origin"]).catch(() => "");
    stands = [...new Set(refs.split("\n").map((r) => r.trim()).filter((r) => r && notBase(r)).map((r) => r.replace(/^origin\//, "")))].sort();
  }
  const only = stands.length > 0 ? `; есть только в стенде: ${stands.slice(0, 3).join(", ")}${stands.length > 3 ? ` и ещё ${stands.length - 3}` : ""}` : "";
  return `ветка ${branch ?? head.slice(0, 8)} не влита в ${tried.join(", ")}${only}`;
}

// ── One workspace of a task (shared with «влить и закрыть», PLG-161) ───

export interface WorkspaceOutcome {
  workspaceId: string;
  kind: string | null;
  directory: string | null;
  branch: string | null;
  // archived — done now; ready — dry-run: would be archived; gone — archived or unknown already;
  // kept — stays, `reason` says why.
  outcome: "archived" | "ready" | "gone" | "kept";
  reason: string | null;
  agentIds: string[];
  // kept for now only: an agent still works in it (PLG-319 waits for its end and tries again).
  busy?: boolean;
}

export interface ArchiveWorkspaceInput {
  workspaceId: string;
  // The task's agents: idle ones in the workspace are archived with it. Anyone else not closed keeps it.
  ownAgentIds: ReadonlySet<string>;
  // Agents not archived (listAgents), read right before.
  agents: readonly ArchiveAgent[];
  // Base branches a worktree's branch must be in.
  bases: readonly string[];
  // Branches that never count as a base (archive.notBases).
  notBases?: readonly string[];
  // Folders never archived with a task (archive.untrackedKeepDirs: the owner's own chats, PLG-319).
  keepDirs?: readonly string[];
  dryRun: boolean;
  git?: Git;
}

export async function archiveTaskWorkspace(paseo: PaseoApi, input: ArchiveWorkspaceInput): Promise<WorkspaceOutcome> {
  const ws = await readWorkspace(paseo, input.workspaceId);
  const base = { workspaceId: input.workspaceId, kind: ws?.kind ?? null, directory: ws?.directory ?? null, branch: ws?.branch ?? null, agentIds: [] as string[] };
  if (!ws || ws.archived) return { ...base, outcome: "gone", reason: null };
  const keep = ws.directory ? (input.keepDirs ?? []).find((dir) => within(ws.directory!, dir)) : undefined;
  if (keep) return { ...base, outcome: "kept", reason: `личная папка владельца (untrackedKeepDirs: ${keep})` };
  const inside = input.agents.filter((a) => a.workspaceId === input.workspaceId);
  const working = inside.filter((a) => WORKING_STATUSES.has(a.status) || a.pending);
  if (working.length > 0) return { ...base, outcome: "kept", reason: `в нём работает агент ${working.map(agentName).join(", ")}`, busy: true };
  const strangers = inside.filter((a) => !input.ownAgentIds.has(a.id) && a.status !== "closed");
  if (strangers.length > 0) return { ...base, outcome: "kept", reason: `в нём агент не этой задачи: ${strangers.map(agentName).join(", ")}` };
  if (!ws.kind || !LOCAL_WORKSPACE_KINDS.has(ws.kind)) {
    const block = await worktreeBlock(ws, input.bases, input.git ?? runGit, input.notBases ?? []);
    if (block) return { ...base, outcome: "kept", reason: block };
  }
  const agentIds = inside.map((a) => a.id);
  if (input.dryRun) return { ...base, outcome: "ready", reason: null, agentIds };
  for (const id of agentIds) await paseo.agents.ref(id).archive().catch(() => undefined);
  let error: string | null;
  try {
    error = (await paseo.workspaces.archive(input.workspaceId)).error;
  } catch (thrown) {
    error = (thrown as Error).message;
  }
  if (error) return { ...base, outcome: "kept", reason: `Paseo не архивировал: ${error}`, agentIds };
  return { ...base, outcome: "archived", reason: null, agentIds };
}

// Every workspace and agent of one task now, whatever its age (PLG-161 «влить и закрыть»): the same
// checks as the pass, one task. A workspace another open task still needs stays; the task is not hidden
// here — the pass hides it after `afterDays`, so it stays in Done meanwhile.
export async function archiveTaskNow(input: { store: TasksApiStore; paseo: PaseoApi; taskId: string; bases: readonly string[]; notBases?: readonly string[]; git?: Git }): Promise<{ workspaces: WorkspaceOutcome[]; agents: number }> {
  const { store, paseo, taskId } = input;
  const agents = await listAgents(paseo);
  const own = ownership(store, agents);
  const ownAgents = own.agentsOf.get(taskId) ?? new Set<string>();
  const workspaces: WorkspaceOutcome[] = [];
  for (const workspaceId of own.workspacesOf.get(taskId) ?? []) {
    const other = [...(own.tasksOfWorkspace.get(workspaceId) ?? [])]
      .filter((id) => id !== taskId)
      .map((id) => store.tasks.getTask(id))
      .find((t) => t && !CLOSED_STATUSES.has(t.status));
    if (other) {
      const ws = await readWorkspace(paseo, workspaceId);
      if (ws && !ws.archived) workspaces.push({ workspaceId, kind: ws.kind, directory: ws.directory, branch: ws.branch, outcome: "kept", reason: `рабочее место нужно задаче ${other.key} (${other.status})`, agentIds: [] });
      continue;
    }
    workspaces.push(await archiveTaskWorkspace(paseo, { workspaceId, ownAgentIds: ownAgents, agents, bases: input.bases, notBases: input.notBases, dryRun: false, git: input.git }));
  }
  const inWorkspaces = new Set(workspaces.flatMap((o) => o.agentIds));
  const stays = new Set(workspaces.filter((o) => o.outcome === "kept").map((o) => o.workspaceId));
  const loose = agents.filter((a) => ownAgents.has(a.id) && !inWorkspaces.has(a.id) && !(a.workspaceId && stays.has(a.workspaceId)) && !WORKING_STATUSES.has(a.status) && !a.pending);
  for (const agent of loose) await paseo.agents.ref(agent.id).archive().catch(() => undefined);
  return { workspaces, agents: workspaces.filter((o) => o.outcome === "archived").reduce((n, o) => n + o.agentIds.length, 0) + loose.length };
}

function agentName(agent: ArchiveAgent): string {
  return `${agent.id.slice(0, 8)}${agent.title ? ` «${agent.title.slice(0, 40)}»` : ""} (${agent.pending ? "ждёт разрешения" : agent.status})`;
}

// ── The board: which tasks and why ─────────────────────────────────────

export interface PlannedTask {
  taskId: string;
  key: string;
  title: string;
  status: string;
  closedAt: string;
  // hide — archived and hidden (dry-run: would be); keep — stays as it is, `reason` says why;
  // partly — some workspaces stay (reasons there), the task stays on the board until they go.
  action: "hide" | "keep" | "partly";
  reason: string | null;
  workspaces: WorkspaceOutcome[];
  agents: number;
}

export interface PlannedUntracked {
  workspaceId: string;
  kind: string | null;
  directory: string | null;
  title: string | null;
  activityAt: string | null;
  outcome: "archived" | "ready" | "kept";
  reason: string | null;
  agentIds: string[];
}

export interface ArchivePlan {
  at: string;
  mode: "dry-run" | "live";
  afterDays: number;
  untrackedAfterDays: number;
  tasks: PlannedTask[];
  untracked: PlannedUntracked[];
  totals: { hide: number; keep: number; partly: number; workspaces: number; agents: number; untracked: number; untrackedKept: number; deferred: number };
}

export interface ArchivePassDeps {
  store: TasksApiStore;
  paseo: PaseoApi;
  config: RelayConfig;
  settings: ArchiveSettings;
  state?: RelayState;
  now: number;
  git?: Git;
  log?: (message: string) => void;
}

type TaskRow = { id: string; key: string; prefix: string; title: string; description: string | null; status: string; updated_at: string; parent_task_id: string | null; last_comment: string | null };

// Closed tasks not hidden yet, with the time of their last change (a comment counts, but not the
// archive's own «не архивировано»: it would put the archive off by afterDays after every note).
function closedTasks(store: TasksApiStore): TaskRow[] {
  return store.db
    .prepare<[{ archive: string }], TaskRow>(
      `SELECT t.id, p.prefix || '-' || t.number AS key, p.prefix, t.title, t.description, t.status, t.updated_at, t.parent_task_id,
              (SELECT MAX(c.created_at) FROM comments c WHERE c.task_id = t.id AND c.author_name IS NOT @archive) AS last_comment
       FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE t.status IN ('done', 'canceled') AND t.archived_at IS NULL
       ORDER BY t.updated_at`,
    )
    .all({ archive: ARCHIVE_AUTHOR });
}

function tableExists(store: TasksApiStore, name: string): boolean {
  return Boolean(store.db.prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

// Who owns what: workspaces and agents of every task (threads, relay runs, their child agents).
interface Ownership {
  agentsOf: Map<string, Set<string>>;
  workspacesOf: Map<string, Set<string>>;
  tasksOfWorkspace: Map<string, Set<string>>;
  basesOf: Map<string, Set<string>>;
}

function add(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}

function ownership(store: TasksApiStore, agents: readonly ArchiveAgent[]): Ownership {
  const agentsOf = new Map<string, Set<string>>();
  const workspacesOf = new Map<string, Set<string>>();
  const basesOf = new Map<string, Set<string>>();
  for (const row of store.db.prepare<[], { task_id: string; thread_id: string; workspace_id: string | null }>("SELECT task_id, thread_id, workspace_id FROM task_threads").all()) {
    add(agentsOf, row.task_id, row.thread_id);
    if (row.workspace_id) add(workspacesOf, row.task_id, row.workspace_id);
  }
  if (tableExists(store, "relay_runs")) {
    for (const row of store.db.prepare<[], { task_id: string; agent_id: string | null; workspace_id: string | null; base_branch: string | null }>("SELECT task_id, agent_id, workspace_id, base_branch FROM relay_runs").all()) {
      if (row.agent_id) add(agentsOf, row.task_id, row.agent_id);
      if (row.workspace_id) add(workspacesOf, row.task_id, row.workspace_id);
      if (row.base_branch) add(basesOf, row.task_id, row.base_branch);
    }
  }
  // Child agents (a manager's step agents) are the task's work too, and so are their workspaces.
  const children = new Map<string, string[]>();
  for (const row of store.db.prepare<[], { agent_id: string; parent_id: string }>("SELECT agent_id, parent_id FROM agent_parents").all()) {
    children.set(row.parent_id, [...(children.get(row.parent_id) ?? []), row.agent_id]);
  }
  for (const [, set] of agentsOf) {
    const queue = [...set];
    while (queue.length > 0) {
      for (const child of children.get(queue.shift()!) ?? []) {
        if (set.has(child)) continue;
        set.add(child);
        queue.push(child);
      }
    }
  }
  const workspaceOfAgent = new Map(agents.map((a) => [a.id, a.workspaceId]));
  for (const [taskId, set] of agentsOf) {
    for (const agentId of set) {
      const ws = workspaceOfAgent.get(agentId);
      if (ws) add(workspacesOf, taskId, ws);
    }
  }
  const tasksOfWorkspace = new Map<string, Set<string>>();
  for (const [taskId, set] of workspacesOf) for (const ws of set) add(tasksOfWorkspace, ws, taskId);
  return { agentsOf, workspacesOf, tasksOfWorkspace, basesOf };
}

function idsOf(store: TasksApiStore, table: string, sql: string): Set<string> {
  if (!tableExists(store, table)) return new Set();
  return new Set(store.db.prepare<[], { id: string }>(sql).all().map((r) => r.id));
}

type KeepFacts = { home: Set<string>; resume: Set<string>; blocks: Set<string>; waits: Set<string>; openRuns: Set<string>; waitingLabel: Set<string> };

function keepFacts(store: TasksApiStore, config: RelayConfig): KeepFacts {
  return {
    home: new Set(config.chains.map((c) => store.tasks.getTaskByKey(c.homeTask)?.id).filter((id): id is string => Boolean(id))),
    resume: idsOf(store, "relay_resume", "SELECT task_id AS id FROM relay_resume"),
    blocks: idsOf(store, "task_blocks", "SELECT task_id AS id FROM task_blocks WHERE resolved_at IS NULL UNION SELECT blocker_id AS id FROM task_blocks WHERE resolved_at IS NULL"),
    waits: idsOf(store, "relay_waits", "SELECT task_id AS id FROM relay_waits"),
    openRuns: idsOf(store, "relay_runs", "SELECT task_id AS id FROM relay_runs WHERE ended_at IS NULL"),
    waitingLabel: idsOf(store, "task_labels", `SELECT tl.task_id AS id FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE l.name = '${(config.labels.waiting ?? "waiting").replace(/'/g, "''")}' COLLATE NOCASE`),
  };
}

// Why a closed task stays as it is, or null.
function keepReason(store: TasksApiStore, task: Pick<TaskRow, "id">, facts: KeepFacts): string | null {
  if (facts.home.has(task.id)) return "дом цепочки эстафеты";
  if (facts.resume.has(task.id)) return "ждёт продолжения эстафеты (relay_resume)";
  if (facts.blocks.has(task.id)) return "связана ожиданием с другой задачей (task_blocks)";
  if (facts.waits.has(task.id) || facts.waitingLabel.has(task.id)) return "ждёт (waiting)";
  if (facts.openRuns.has(task.id)) return "у эстафеты открыт запуск по задаче";
  const open = store.tasks.listSubtasks(task.id).filter((t) => !CLOSED_STATUSES.has(t.status));
  if (open.length > 0) return `эпик: открытые подзадачи ${open.map((t) => t.key).join(", ")}`;
  return null;
}

export async function planAndArchive(deps: ArchivePassDeps): Promise<ArchivePlan> {
  const { store, paseo, config, settings, now } = deps;
  const dryRun = settings.mode !== "live";
  const git = deps.git ?? runGit;
  const at = new Date(now).toISOString();
  // A task opened again comes back on the board.
  if (!dryRun) store.db.prepare("UPDATE tasks SET archived_at = NULL WHERE archived_at IS NOT NULL AND status NOT IN ('done', 'canceled')").run();
  const agents = await listAgents(paseo);
  const own = ownership(store, agents);
  const facts = keepFacts(store, config);
  const cutoff = now - settings.afterDays * DAY_MS;
  const eligible = new Map<string, TaskRow>();
  const kept = new Map<string, { task: TaskRow; reason: string }>();
  for (const task of closedTasks(store)) {
    const closedAt = [task.updated_at, task.last_comment].filter((t): t is string => Boolean(t)).sort().at(-1)!;
    if (Date.parse(closedAt) > cutoff) continue;
    const reason = keepReason(store, task, facts);
    if (reason) kept.set(task.id, { task, reason });
    else eligible.set(task.id, task);
  }
  // A sub-task leaves the board with its epic or after it: the epic's progress and the relay's view of it
  // («нарезан», «все подзадачи закрыты») count the sub-tasks on the board. Its workspaces need not wait
  // for the epic (PLG-290, §17.3): they go by the same checks (merged, clean, no live agent), the task
  // itself stays on the board — `heldByEpic`.
  const hidden = idsOf(store, "tasks", "SELECT id FROM tasks WHERE archived_at IS NOT NULL");
  const heldByEpic = new Map<string, string>();
  for (const task of [...eligible.values()]) {
    if (!task.parent_task_id || hidden.has(task.parent_task_id) || eligible.has(task.parent_task_id)) continue;
    const parent = store.tasks.getTask(task.parent_task_id);
    if (!parent) continue;
    heldByEpic.set(task.id, CLOSED_STATUSES.has(parent.status) ? `подзадача эпика ${parent.key}, он ещё на доске` : `подзадача открытого эпика ${parent.key}`);
  }
  // A workspace another task still needs stays (a shared folder, an open task's workspace).
  // Tasks hidden before left nothing there to keep (`hidden` above).
  const neededBy = (workspaceId: string, taskId: string): string | null => {
    for (const other of own.tasksOfWorkspace.get(workspaceId) ?? []) {
      if (other === taskId || eligible.has(other) || hidden.has(other)) continue;
      const t = store.tasks.getTask(other);
      if (t) return `${t.key} (${t.status})`;
    }
    return null;
  };
  const planned: PlannedTask[] = [];
  const done = new Map<string, WorkspaceOutcome>();
  let budget = settings.maxPerPass;
  let deferred = 0;
  for (const task of eligible.values()) {
    const ownAgents = own.agentsOf.get(task.id) ?? new Set<string>();
    const bases = [...new Set([...(own.basesOf.get(task.id) ?? []), ...ownBase(task), ...(settings.projectBases[task.prefix] ?? []), ...settings.baseBranches])];
    const outcomes: WorkspaceOutcome[] = [];
    let waiting = false;
    for (const workspaceId of own.workspacesOf.get(task.id) ?? []) {
      const seen = done.get(workspaceId);
      if (seen) {
        outcomes.push(seen);
        continue;
      }
      const needed = neededBy(workspaceId, task.id);
      if (needed) {
        const ws = await readWorkspace(paseo, workspaceId);
        if (!ws || ws.archived) outcomes.push({ workspaceId, kind: ws?.kind ?? null, directory: ws?.directory ?? null, branch: ws?.branch ?? null, outcome: "gone", reason: null, agentIds: [] });
        else outcomes.push({ workspaceId, kind: ws.kind, directory: ws.directory, branch: ws.branch, outcome: "kept", reason: `рабочее место нужно задаче ${needed}`, agentIds: [] });
        continue;
      }
      if (!dryRun && budget <= 0) {
        waiting = true;
        continue;
      }
      // Agents of every eligible task sharing it are its own.
      const owners = new Set<string>(ownAgents);
      for (const other of own.tasksOfWorkspace.get(workspaceId) ?? []) for (const id of own.agentsOf.get(other) ?? []) owners.add(id);
      const outcome = await archiveTaskWorkspace(paseo, { workspaceId, ownAgentIds: owners, agents, bases, notBases: settings.notBases, keepDirs: settings.untrackedKeepDirs, dryRun, git });
      if (outcome.outcome === "archived") budget -= 1;
      done.set(workspaceId, outcome);
      outcomes.push(outcome);
    }
    if (waiting) {
      deferred += 1;
      const held = heldByEpic.get(task.id);
      if (held) planned.push({ taskId: task.id, key: task.key, title: task.title, status: task.status, closedAt: closedAtOf(task), action: "keep", reason: held, workspaces: outcomes, agents: 0 });
      continue;
    }
    const stays = outcomes.filter((o) => o.outcome === "kept");
    // Agents of the task outside its workspaces (none, or one already archived): archived with it.
    const inWorkspaces = new Set(outcomes.flatMap((o) => o.agentIds));
    const loose = agents.filter((a) => ownAgents.has(a.id) && !inWorkspaces.has(a.id) && !stays.some((o) => o.workspaceId === a.workspaceId) && !WORKING_STATUSES.has(a.status) && !a.pending);
    if (!dryRun) for (const agent of loose) await paseo.agents.ref(agent.id).archive().catch(() => undefined);
    const agentCount = inWorkspaces.size + loose.length;
    const closedAt = closedAtOf(task);
    const staysWhy = stays.map((o) => `${o.workspaceId}: ${o.reason}`).join("; ");
    const held = heldByEpic.get(task.id);
    // Held by its epic: the workspaces went (or stay with their reasons), the task stays on the board.
    const entry: PlannedTask = held
      ? { taskId: task.id, key: task.key, title: task.title, status: task.status, closedAt, action: "keep", reason: stays.length > 0 ? `${held}; ${staysWhy}` : held, workspaces: outcomes, agents: agentCount }
      : { taskId: task.id, key: task.key, title: task.title, status: task.status, closedAt, action: stays.length > 0 ? "partly" : "hide", reason: stays.length > 0 ? staysWhy : null, workspaces: outcomes, agents: agentCount };
    planned.push(entry);
    if (dryRun) continue;
    if (held) {
      for (const o of stays) noteKept(deps, task, o, held);
    } else if (stays.length === 0) {
      store.db.prepare("UPDATE tasks SET archived_at = ? WHERE id = ?").run(at, task.id);
    } else {
      for (const o of stays) noteKept(deps, task, o);
    }
  }
  for (const { task, reason } of kept.values()) {
    planned.push({ taskId: task.id, key: task.key, title: task.title, status: task.status, closedAt: closedAtOf(task), action: "keep", reason, workspaces: [], agents: 0 });
  }
  const untracked = await untrackedWorkspaces(deps, own, agents, dryRun, budget);
  const plan: ArchivePlan = {
    at,
    mode: dryRun ? "dry-run" : "live",
    afterDays: settings.afterDays,
    untrackedAfterDays: settings.untrackedAfterDays,
    tasks: planned,
    untracked,
    totals: {
      hide: planned.filter((t) => t.action === "hide").length,
      keep: planned.filter((t) => t.action === "keep").length,
      partly: planned.filter((t) => t.action === "partly").length,
      workspaces: planned.flatMap((t) => t.workspaces).filter((w, i, all) => (w.outcome === "archived" || w.outcome === "ready") && all.findIndex((x) => x.workspaceId === w.workspaceId) === i).length,
      agents: planned.reduce((sum, t) => sum + t.agents, 0) + untracked.filter((u) => u.outcome !== "kept").reduce((sum, u) => sum + u.agentIds.length, 0),
      untracked: untracked.filter((u) => u.outcome !== "kept").length,
      untrackedKept: untracked.filter((u) => u.outcome === "kept").length,
      deferred,
    },
  };
  return plan;
}

function closedAtOf(task: TaskRow): string {
  return [task.updated_at, task.last_comment].filter((t): t is string => Boolean(t)).sort().at(-1)!;
}

// The task's own «База:» line (PLG-89); a broken line is no base here — the relay asks about it.
function ownBase(task: TaskRow): string[] {
  try {
    const base = taskBaseBranch(task.description);
    return base ? [base] : [];
  } catch {
    return [];
  }
}

// A kept workspace of a task: one comment per workspace and reason (live only). `heldBy` — a sub-task
// on the board for its epic: it stays there anyway, the comment says what keeps the workspace.
function noteKept(deps: ArchivePassDeps, task: TaskRow, o: WorkspaceOutcome, heldBy?: string): void {
  const key = `archive-kept:${task.id}:${o.workspaceId}:${o.reason}`;
  if (deps.state ? !deps.state.once(key) : false) return;
  const what = `рабочее место ${o.workspaceId}${o.kind ? ` (${o.kind}${o.branch ? `, ветка ${o.branch}` : ""})` : ""}`;
  deps.store.tasks.createComment({
    taskId: task.id,
    kind: "system",
    authorName: ARCHIVE_AUTHOR,
    presetName: null,
    threadId: null,
    body: heldBy
      ? `Архив: не архивировано: ${what} — ${o.reason}. Задача на доске, пока на ней эпик (${heldBy}); рабочее место уйдёт в архив, когда ветка будет влита и чиста (архив смотрит раз в ${deps.settings.intervalMinutes} мин).`
      : `Архив: не архивировано: ${what} — ${o.reason}. Задача останется на доске, пока рабочее место не уйдёт в архив (влейте ветку или уберите незакоммиченное; архив смотрит раз в ${deps.settings.intervalMinutes} мин).`,
  });
}

// Workspaces of no task: local only, quiet longer than untrackedAfterDays, no live agent (§17).
async function untrackedWorkspaces(deps: ArchivePassDeps, own: Ownership, agents: readonly ArchiveAgent[], dryRun: boolean, budget: number): Promise<PlannedUntracked[]> {
  const { paseo, settings, now } = deps;
  const cutoff = now - settings.untrackedAfterDays * DAY_MS;
  const out: PlannedUntracked[] = [];
  let workspaces: ArchiveWorkspaceInfo[];
  try {
    workspaces = await listWorkspaces(paseo);
  } catch (error) {
    deps.log?.(`архив: список рабочих мест не прочитан — ${(error as Error).message}`);
    return out;
  }
  const ownedAgents = new Set<string>();
  for (const set of own.agentsOf.values()) for (const id of set) ownedAgents.add(id);
  for (const ws of workspaces) {
    if (ws.archived || own.tasksOfWorkspace.has(ws.id)) continue;
    // A worktree of no task is never touched; neither is a workspace the owner pinned.
    if (!ws.kind || !LOCAL_WORKSPACE_KINDS.has(ws.kind) || ws.pinned) continue;
    if (ws.directory && settings.untrackedKeepDirs.some((keep) => within(ws.directory!, keep))) continue;
    const inside = agents.filter((a) => a.workspaceId === ws.id);
    // An agent of a task in it: the workspace is that task's, whatever Paseo's records say.
    if (inside.some((a) => ownedAgents.has(a.id))) continue;
    const last = [ws.activityAt, ...inside.map((a) => a.updatedAt)].filter((t): t is string => Boolean(t)).sort().at(-1) ?? null;
    if (!last || Date.parse(last) > cutoff) continue;
    const base = { workspaceId: ws.id, kind: ws.kind, directory: ws.directory, title: ws.title, activityAt: last, agentIds: inside.map((a) => a.id) };
    const working = inside.filter((a) => WORKING_STATUSES.has(a.status) || a.pending);
    if (working.length > 0) {
      out.push({ ...base, outcome: "kept", reason: `в нём работает агент ${working.map(agentName).join(", ")}` });
      continue;
    }
    if (dryRun) {
      out.push({ ...base, outcome: "ready", reason: null });
      continue;
    }
    if (budget <= 0) continue;
    for (const agent of inside) await paseo.agents.ref(agent.id).archive().catch(() => undefined);
    let error: string | null;
    try {
      error = (await paseo.workspaces.archive(ws.id)).error;
    } catch (thrown) {
      error = (thrown as Error).message;
    }
    if (error) out.push({ ...base, outcome: "kept", reason: `Paseo не архивировал: ${error}` });
    else {
      budget -= 1;
      out.push({ ...base, outcome: "archived", reason: null });
    }
  }
  return out;
}

function within(path: string, dir: string): boolean {
  const base = dir.replace(/\/+$/, "");
  return path === base || path.startsWith(`${base}/`);
}

// ── At once when a task closes (PLG-319) ──────────────────────────────
// Owner 01.01.2027: a task gone Done/Canceled (button, command, reviewer, «влить и закрыть», the owner's
// answer — any way, the board is read) has its agents and workspaces archived at once, by the checks of
// the pass: a worktree only merged and clean, a workspace another open task needs stays, the owner's own
// folders (`untrackedKeepDirs`) stay, a task the pass would not touch (waits, open relay run, an epic with
// open sub-tasks and so its lead, the chain's home) is not touched. An agent still at work (the reviewer
// finishing its verdict) keeps its workspace: tried again on every check until it ends. The task itself
// stays in Done; the pass hides it after `afterDays` and catches what stayed (a failure, a hang).
// Each closing (task + its `updated_at`) is settled once: opened and closed again — looked at again.

export const CLOSED_NOW_FILE = "archive-closed-now.json";
const CLOSED_NOW_KEEP = 60;

export interface ClosedNowEntry {
  taskId: string;
  key: string;
  status: string;
  at: string;
  archivedWorkspaces: number;
  agents: number;
  // Workspaces that stayed, with the reason (archived ones are a count).
  kept: WorkspaceOutcome[];
}

export interface ClosedNowResult {
  settled: ClosedNowEntry[];
  // Tasks tried again on the next check: an agent still at work, or the relay's run still open.
  waiting: { key: string; reason: string }[];
}

const closedNowKey = (task: Pick<TaskRow, "id" | "updated_at">) => `archive-now:${task.id}:${task.updated_at}`;

export async function archiveClosedNow(deps: ArchivePassDeps): Promise<ClosedNowResult> {
  const { store, paseo, config, settings, state, now } = deps;
  const result: ClosedNowResult = { settled: [], waiting: [] };
  if (settings.mode !== "live" || !settings.onClose || !state) return result;
  const git = deps.git ?? runGit;
  // Older closings belong to the pass; a fresh one not settled yet is looked at (SQL only until one is).
  const since = now - settings.afterDays * DAY_MS;
  const fresh = closedTasks(store).filter((t) => Date.parse(t.updated_at) > since && !state.seen(closedNowKey(t)));
  if (fresh.length === 0) return result;
  const facts = keepFacts(store, config);
  const ready: TaskRow[] = [];
  for (const task of fresh) {
    const reason = keepReason(store, task, facts);
    // The relay's run still open: its agent is finishing, the relay closes the run on its pass.
    if (reason && facts.openRuns.has(task.id)) result.waiting.push({ key: task.key, reason });
    // Waits, the home, an epic with open sub-tasks: the pass decides later (no line, nothing archived).
    else if (reason) state.once(closedNowKey(task));
    else ready.push(task);
  }
  if (ready.length === 0) return result;
  const agents = await listAgents(paseo);
  const own = ownership(store, agents);
  const hidden = idsOf(store, "tasks", "SELECT id FROM tasks WHERE archived_at IS NOT NULL");
  // Another task needs the workspace unless it is closed with nothing holding it (or hidden already).
  const neededBy = (workspaceId: string, taskId: string): string | null => {
    for (const other of own.tasksOfWorkspace.get(workspaceId) ?? []) {
      if (other === taskId || hidden.has(other)) continue;
      const t = store.tasks.getTask(other);
      if (!t) continue;
      if (!CLOSED_STATUSES.has(t.status) || keepReason(store, { id: other }, facts)) return `${t.key} (${t.status})`;
    }
    return null;
  };
  let budget = settings.maxPerPass;
  for (const task of ready) {
    if (budget <= 0) break;
    const ownAgents = own.agentsOf.get(task.id) ?? new Set<string>();
    const bases = [...new Set([...(own.basesOf.get(task.id) ?? []), ...ownBase(task), ...(settings.projectBases[task.prefix] ?? []), ...settings.baseBranches])];
    const outcomes: WorkspaceOutcome[] = [];
    for (const workspaceId of own.workspacesOf.get(task.id) ?? []) {
      const needed = neededBy(workspaceId, task.id);
      if (needed) {
        const ws = await readWorkspace(paseo, workspaceId);
        if (ws && !ws.archived) outcomes.push({ workspaceId, kind: ws.kind, directory: ws.directory, branch: ws.branch, outcome: "kept", reason: `рабочее место нужно задаче ${needed}`, agentIds: [] });
        continue;
      }
      const owners = new Set<string>(ownAgents);
      for (const other of own.tasksOfWorkspace.get(workspaceId) ?? []) for (const id of own.agentsOf.get(other) ?? []) owners.add(id);
      const outcome = await archiveTaskWorkspace(paseo, { workspaceId, ownAgentIds: owners, agents, bases, notBases: settings.notBases, keepDirs: settings.untrackedKeepDirs, dryRun: false, git });
      if (outcome.outcome === "archived") budget -= 1;
      outcomes.push(outcome);
    }
    const stays = outcomes.filter((o) => o.outcome === "kept");
    const inWorkspaces = new Set(outcomes.filter((o) => o.outcome === "archived").flatMap((o) => o.agentIds));
    // The task's agents outside what was archived and what stays (none, or one already archived).
    const mine = agents.filter((a) => ownAgents.has(a.id) && !inWorkspaces.has(a.id) && !(a.workspaceId && stays.some((o) => o.workspaceId === a.workspaceId)));
    const loose = mine.filter((a) => !WORKING_STATUSES.has(a.status) && !a.pending);
    const busyLoose = mine.filter((a) => WORKING_STATUSES.has(a.status) || a.pending);
    for (const agent of loose) await paseo.agents.ref(agent.id).archive().catch(() => undefined);
    const busy = stays.filter((o) => o.busy);
    if (busy.length > 0 || busyLoose.length > 0) {
      // Archived what could go; the rest waits for its agent's end (next check).
      const why = [...busy.map((o) => o.reason ?? ""), ...busyLoose.map((a) => `работает агент ${agentName(a)}`)].join("; ");
      result.waiting.push({ key: task.key, reason: why });
      if (inWorkspaces.size + loose.length > 0 || outcomes.some((o) => o.outcome === "archived")) {
        closedNowLine(deps, task, outcomes.filter((o) => o.outcome === "archived").length, inWorkspaces.size + loose.length, [], `ждёт конца агента: ${why}`);
      }
      continue;
    }
    state.once(closedNowKey(task));
    const archived = outcomes.filter((o) => o.outcome === "archived").length;
    const agentCount = inWorkspaces.size + loose.length;
    if (archived === 0 && agentCount === 0 && stays.length === 0) continue;
    for (const o of stays) noteKept(deps, task, o);
    closedNowLine(deps, task, archived, agentCount, stays, null);
    result.settled.push({ taskId: task.id, key: task.key, status: task.status, at: new Date(now).toISOString(), archivedWorkspaces: archived, agents: agentCount, kept: stays });
  }
  if (result.settled.length > 0) recordClosedNow(store.dataDir, result.settled);
  return result;
}

function closedNowLine(deps: ArchivePassDeps, task: TaskRow, workspaces: number, agents: number, stays: WorkspaceOutcome[], waits: string | null): void {
  const chainId = deps.config.chains[0]?.id;
  if (!chainId || !deps.state) return;
  const status = task.status === "done" ? "Done" : "Canceled";
  const left = stays.map((o) => `${o.workspaceId}${o.kind ? ` (${o.kind}${o.branch ? `, ветка ${o.branch}` : ""})` : ""} — ${o.reason}`);
  const parts = [`рабочих мест ${workspaces}, агентов ${agents}`];
  if (left.length > 0) parts.push(`оставлено: ${left.join("; ")}`);
  if (waits) parts.push(waits);
  const text = `${task.key} ${status} → архив сразу: ${parts.join("; ")}. Задача в ${status}, скроется через ${deps.settings.afterDays} дн.${left.length > 0 ? " Список: paseo-tasks relay archive." : ""}`;
  deps.state.addEvent({ chainId, taskId: task.id, taskKey: task.key, type: "archive", text });
  deps.log?.(text);
}

export function readClosedNow(dataDir: string): ClosedNowEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir, CLOSED_NOW_FILE), "utf8")) as { entries?: ClosedNowEntry[] };
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

function recordClosedNow(dataDir: string, entries: ClosedNowEntry[]): void {
  const ids = new Set(entries.map((e) => e.taskId));
  const all = [...readClosedNow(dataDir).filter((e) => !ids.has(e.taskId)), ...entries].slice(-CLOSED_NOW_KEEP);
  const path = join(dataDir, CLOSED_NOW_FILE);
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ entries: all }, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

// Kept workspaces of closings still on the board and still closed (for `relay archive`).
export function closedNowKept(store: TasksApiStore, entries: readonly ClosedNowEntry[]): ClosedNowEntry[] {
  return entries.filter((e) => {
    if (e.kept.length === 0) return false;
    const row = store.db.prepare<[string], { status: string; archived_at: string | null }>("SELECT status, archived_at FROM tasks WHERE id = ?").get(e.taskId);
    return Boolean(row && CLOSED_STATUSES.has(row.status) && !row.archived_at);
  });
}

export function closedNowText(entries: readonly ClosedNowEntry[]): string {
  if (entries.length === 0) return "";
  const lines = [`Сразу при закрытии — рабочие места оставлены (${entries.length}):`];
  for (const e of entries) {
    lines.push(`  ${e.key} ${e.status} ${e.at.slice(0, 16).replace("T", " ")} — в архив рабочих мест: ${e.archivedWorkspaces}, агентов: ${e.agents}`);
    for (const w of e.kept) lines.push(wsLine(w));
  }
  return lines.join("\n");
}

// ── Plan file and text ─────────────────────────────────────────────────

export function readArchivePlan(dataDir: string): ArchivePlan | null {
  try {
    return JSON.parse(readFileSync(join(dataDir, ARCHIVE_PLAN_FILE), "utf8")) as ArchivePlan;
  } catch {
    return null;
  }
}

export function writeArchivePlan(dataDir: string, plan: ArchivePlan): void {
  const path = join(dataDir, ARCHIVE_PLAN_FILE);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(plan, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

export function planSummary(plan: ArchivePlan): string {
  const t = plan.totals;
  const verb = plan.mode === "live" ? { hide: "скрыто", ws: "в архив ушло" } : { hide: "скрыть", ws: "в архив" };
  const parts = [
    `${verb.hide} задач: ${t.hide}`,
    `${verb.ws} рабочих мест: ${t.workspaces} задач и ${t.untracked} без задачи, агентов: ${t.agents}`,
    `оставить: ${t.keep} задач, ${t.partly} частично, ${t.untrackedKept} рабочих мест без задачи`,
  ];
  if (t.deferred > 0) parts.push(`на следующий проход: ${t.deferred}`);
  return `Архив (${plan.mode}, закрытые дольше ${plan.afterDays} дн.): ${parts.join("; ")}.`;
}

function wsLine(w: WorkspaceOutcome): string {
  const what = `${w.workspaceId} ${w.kind ?? "?"}${w.branch ? ` ${w.branch}` : ""}${w.directory ? ` ${w.directory}` : ""}`;
  const verdict = { archived: "архивировано", ready: "в архив", gone: "уже в архиве", kept: `оставить — ${w.reason}` }[w.outcome];
  return `    ${what}: ${verdict}${w.agentIds.length > 0 ? `; агентов: ${w.agentIds.length}` : ""}`;
}

export function planText(plan: ArchivePlan): string {
  const lines = [planSummary(plan), `Составлен: ${plan.at}`, ""];
  const group = (title: string, items: PlannedTask[]) => {
    if (items.length === 0) return;
    lines.push(`${title} (${items.length}):`);
    for (const t of items) {
      lines.push(`  ${t.key} ${t.status} ${t.closedAt.slice(0, 10)} — ${t.title}${t.action === "keep" ? ` — ${t.reason}` : ""}`);
      for (const w of t.workspaces) if (w.outcome !== "gone") lines.push(wsLine(w));
      const gone = t.workspaces.filter((w) => w.outcome === "gone").length;
      if (gone > 0) lines.push(`    уже в архиве рабочих мест: ${gone}`);
    }
    lines.push("");
  };
  group(plan.mode === "live" ? "Скрыты" : "Скрыть", plan.tasks.filter((t) => t.action === "hide"));
  group("Частично — задача остаётся, пока рабочее место не уйдёт", plan.tasks.filter((t) => t.action === "partly"));
  group("Не трогать", plan.tasks.filter((t) => t.action === "keep"));
  if (plan.untracked.length > 0) {
    lines.push(`Рабочие места без задачи, тише ${plan.untrackedAfterDays} дн. (${plan.untracked.length}):`);
    for (const u of plan.untracked) {
      const verdict = u.outcome === "kept" ? `оставить — ${u.reason}` : u.outcome === "archived" ? "архивировано" : "в архив";
      lines.push(`  ${u.workspaceId} ${u.kind ?? "?"} ${u.directory ?? ""}${u.title ? ` «${u.title}»` : ""} — последняя активность ${u.activityAt?.slice(0, 10) ?? "?"}: ${verdict}${u.agentIds.length ? `; агентов: ${u.agentIds.length}` : ""}`);
    }
  }
  return lines.join("\n").trimEnd();
}

// ── The pass and its timer ─────────────────────────────────────────────

export interface ArchiveRunnerDeps {
  store: TasksApiStore;
  getPaseo: () => PaseoApi | null;
  ensurePaseo?: () => Promise<void>;
  state?: RelayState;
  now?: () => number;
  git?: Git;
  log?: (message: string) => void;
}

export type ArchivePassResult = { status: "off" | "no-paseo" } | { status: "invalid"; error: string } | { status: "ok"; plan: ArchivePlan };

// One pass: reads relay.json, plans (and in live mode archives), writes the plan, one feed line when
// the totals change.
export async function runArchivePass(deps: ArchiveRunnerDeps): Promise<ArchivePassResult> {
  const loaded = readRelayConfig(deps.store.dataDir);
  if (loaded.status !== "ok") return { status: "off" };
  const settings = archiveSettings(loaded.config);
  if (settings.status !== "ok") return settings;
  let paseo = deps.getPaseo();
  if (!paseo && deps.ensurePaseo) {
    await deps.ensurePaseo().catch(() => {});
    paseo = deps.getPaseo();
  }
  if (!paseo) return { status: "no-paseo" };
  const previous = readArchivePlan(deps.store.dataDir);
  const plan = await planAndArchive({ store: deps.store, paseo, config: loaded.config, settings: settings.settings, state: deps.state, now: (deps.now ?? Date.now)(), git: deps.git, log: deps.log });
  writeArchivePlan(deps.store.dataDir, plan);
  const summary = planSummary(plan);
  const changed = plan.mode === "live" ? plan.totals.hide + plan.totals.workspaces + plan.totals.untracked > 0 : !previous || planSummary(previous) !== summary;
  const chainId = loaded.config.chains[0]?.id;
  if (changed && deps.state && chainId) {
    const keys = plan.tasks.filter((t) => t.action === "hide").map((t) => t.key);
    const text = plan.mode === "live" && keys.length > 0 ? `${summary} Скрыты: ${keys.slice(0, 20).join(", ")}${keys.length > 20 ? ` и ещё ${keys.length - 20}` : ""}.` : `${summary} Список: paseo-tasks relay archive.`;
    deps.state.addEvent({ chainId, taskId: null, taskKey: null, type: "archive", text, dryRun: plan.mode !== "live" });
    deps.log?.(text);
  }
  return { status: "ok", plan };
}

let activeRunner: (() => Promise<ArchivePassResult>) | null = null;

// `paseo-tasks relay archive --now` runs a pass in the plugin's process.
export function archiveNow(): Promise<ArchivePassResult> | null {
  return activeRunner ? activeRunner() : null;
}

// At-once archive of fresh closings (PLG-319) in the plugin's process: reads relay.json, then `archiveClosedNow`.
export async function runClosedNow(deps: ArchiveRunnerDeps): Promise<ClosedNowResult | null> {
  const loaded = readRelayConfig(deps.store.dataDir);
  if (loaded.status !== "ok") return null;
  const settings = archiveSettings(loaded.config);
  if (settings.status !== "ok" || settings.settings.mode !== "live" || !settings.settings.onClose) return null;
  let paseo = deps.getPaseo();
  if (!paseo && deps.ensurePaseo) {
    await deps.ensurePaseo().catch(() => {});
    paseo = deps.getPaseo();
  }
  if (!paseo) return null;
  return archiveClosedNow({ store: deps.store, paseo, config: loaded.config, settings: settings.settings, state: deps.state, now: (deps.now ?? Date.now)(), git: deps.git, log: deps.log });
}

// The timer: a pass every `intervalMinutes` of relay.json (read each time), the first a minute after start;
// between passes, fresh closings every `onCloseCheckSeconds` (PLG-319). One at a time.
export function startArchive(deps: ArchiveRunnerDeps & { firstDelayMs?: number; tickMs?: number }): () => void {
  let stopped = false;
  let running: Promise<ArchivePassResult> | null = null;
  let closing: Promise<unknown> | null = null;
  let lastAt = 0;
  let lastClosedAt = 0;
  let started = false;
  let lastError: string | null = null;
  const now = deps.now ?? Date.now;
  const pass = async (): Promise<ArchivePassResult> => {
    if (running) return running;
    // A check of closings at work finishes first: both archive the same workspaces.
    if (closing) await closing.catch(() => undefined);
    if (running) return running;
    lastAt = now();
    running = runArchivePass(deps)
      .then((result) => {
        if (result.status === "invalid" && result.error !== lastError) deps.log?.(`архив выключен: ${result.error}`);
        lastError = result.status === "invalid" ? result.error : null;
        return result;
      })
      .catch((error: unknown) => {
        deps.log?.(`архив: проход не удался — ${error instanceof Error ? error.message : String(error)}`);
        return { status: "off" } as ArchivePassResult;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  const checkClosed = (): void => {
    lastClosedAt = now();
    closing = runClosedNow(deps)
      .catch((error: unknown) => {
        deps.log?.(`архив сразу при закрытии не удался — ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        closing = null;
      });
  };
  const tick = (): void => {
    if (stopped || running || closing) return;
    const loaded = readRelayConfig(deps.store.dataDir);
    if (loaded.status !== "ok") return;
    const settings = archiveSettings(loaded.config);
    if (settings.status === "off") return;
    const minutes = settings.status === "ok" ? settings.settings.intervalMinutes : 15;
    if (started && now() - lastAt >= minutes * 60_000) {
      void pass();
      return;
    }
    if (settings.status === "ok" && settings.settings.onClose && settings.settings.mode === "live" && now() - lastClosedAt >= settings.settings.onCloseCheckSeconds * 1000) checkClosed();
  };
  activeRunner = pass;
  const first = setTimeout(() => {
    started = true;
    if (!stopped) void pass();
  }, deps.firstDelayMs ?? 60_000);
  const timer = setInterval(tick, deps.tickMs ?? 10_000);
  return () => {
    stopped = true;
    if (activeRunner === pass) activeRunner = null;
    clearTimeout(first);
    clearInterval(timer);
  };
}
