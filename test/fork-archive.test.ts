// Fork tests (FORK.md): the archive of closed tasks and their workspaces (PLG-159, design §17, §20 п. 50–58).
// Real SQLite store, a fake Paseo daemon and real git repositories for worktrees.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { archiveClosedNow, archiveSettings, archiveTaskWorkspace, planAndArchive, planText, runArchivePass, startArchive, type ArchiveSettings } from "../server/fork/archive";
import { parseRelayConfig, type RelayConfig } from "../server/relay/config";
import { createRelayState, type RelayState } from "../server/relay/state";
import { ensureBlocksTable } from "../server/fork/deps";
import { openTasksDatabase } from "../server/sqlite";

type Agent = { id: string; status: string; workspaceId: string | null; updatedAt: string; archivedAt: string | null; pendingPermissions: unknown[]; title?: string };
type Ws = { kind: string; dir: string; archived: boolean; activityAt: string | null; pinnedAt?: string | null; branch?: string };

const DAY = 86_400_000;
const isDir = (path: string) => existsSync(path);
const NOW = Date.parse("2026-12-29T09:00:00.000Z");
const OLD = new Date(NOW - 10 * DAY).toISOString();

function fakePaseo() {
  const agents = new Map<string, Agent>();
  const workspaces = new Map<string, Ws>();
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const refuse = new Map<string, string>();
  const paseo = {
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => {
          const ws = workspaces.get(id);
          if (!ws) return null;
          return { id, workspaceDirectory: ws.dir, projectRootPath: ws.dir, workspaceKind: ws.kind, name: ws.branch ?? "ws", title: null, worktreeSlug: ws.branch ?? null, archivingAt: null, archivedAt: ws.archived ? OLD : null, status: "done", activityAt: ws.activityAt, pinnedAt: ws.pinnedAt ?? null, gitRuntime: ws.branch ? { currentBranch: ws.branch } : null };
        },
      }),
      list: async () => ({
        entries: [...workspaces.entries()].filter(([, ws]) => !ws.archived).map(([id, ws]) => ({ id, workspaceDirectory: ws.dir, projectRootPath: ws.dir, workspaceKind: ws.kind, name: "ws", title: null, archivingAt: null, status: "done", activityAt: ws.activityAt, pinnedAt: ws.pinnedAt ?? null })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      archive: async (id: string) => {
        const why = refuse.get(id);
        if (why) return { requestId: "r", workspaceId: id, archivedAt: null, error: why };
        archivedWorkspaces.push(id);
        const ws = workspaces.get(id);
        if (ws) ws.archived = true;
        return { requestId: "r", workspaceId: id, archivedAt: new Date(NOW).toISOString(), error: null };
      },
    },
    agents: {
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id: string) => ({
        archive: async () => {
          const agent = agents.get(id);
          if (agent) agent.archivedAt = new Date(NOW).toISOString();
          archivedAgents.push(id);
          return { archivedAt: new Date(NOW).toISOString() };
        },
      }),
    },
  };
  return { paseo, agents, workspaces, archivedAgents, archivedWorkspaces, refuse };
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
}

describe("PLG-159: archive of closed tasks and their workspaces", () => {
  let dir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let state: RelayState;
  let fake: ReturnType<typeof fakePaseo>;
  let config: RelayConfig;
  let n = 0;

  const board = { version: 2, id: "factory", mode: "live", projects: ["PLG"], homeTask: "PLG-1", presets: { executor: "Dev", reviewers: ["Review"], handoff: "Handoff" } };

  function parse(extra: Record<string, unknown> = {}): RelayConfig {
    const loaded = parseRelayConfig(JSON.stringify({ ...board, ...extra }));
    if (loaded.status !== "ok") throw new Error(loaded.status === "invalid" ? loaded.error : "missing");
    return loaded.config;
  }

  const settings = (over: Partial<ArchiveSettings> = {}): ArchiveSettings => {
    const parsed = archiveSettings({ archive: { afterDays: 3, untrackedAfterDays: 7, ...over } });
    if (parsed.status !== "ok") throw new Error("settings");
    return parsed.settings;
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tasks-archive-"));
    store = createApiStore(openTasksDatabase(join(dir, "tasks.db")), dir);
    domain = createDomainHandlers(store, () => null);
    state = createRelayState(store.db);
    ensureBlocksTable(store.db);
    fake = fakePaseo();
    config = parse();
    n = 0;
    const project = domain.createProject({ name: "PLG", prefix: "PLG", color: "blue", linkedBbProjectId: "prj_demo" }).project;
    // PLG-1: the chain's home.
    domain.createTask({ projectId: project.id, title: "Дом", status: "backlog" });
  });

  afterEach(async () => {
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });

  function projectId() {
    return store.tasks.listProjects()[0]!.id;
  }

  // A task in `status`, last touched `at` (its comments too).
  function card(status: "done" | "canceled" | "todo" | "in_progress" = "done", at = OLD, extra: { parentTaskId?: string; title?: string } = {}) {
    const created = domain.createTask({ projectId: projectId(), title: extra.title ?? `Задача ${++n}`, status, ...(extra.parentTaskId ? { parentTaskId: extra.parentTaskId } : {}) });
    if (!created.ok) throw new Error("task");
    age(created.task.id, at);
    return created.task;
  }

  function age(taskId: string, at = OLD) {
    store.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(at, taskId);
    store.db.prepare("UPDATE comments SET created_at = ? WHERE task_id = ?").run(at, taskId);
  }

  // A workspace with an agent of the task in it (a thread of the card).
  function session(taskId: string, ws: Partial<Ws> & { kind?: string } = {}, agent: Partial<Agent> = {}) {
    const id = `ws-${++n}`;
    fake.workspaces.set(id, { kind: "directory", dir, archived: false, activityAt: OLD, ...ws });
    const agentId = agent.id ?? `agent-${++n}`;
    fake.agents.set(agentId, { id: agentId, status: "idle", workspaceId: id, updatedAt: OLD, archivedAt: null, pendingPermissions: [], ...agent });
    store.tasks.upsertTaskThread({ taskId, threadId: agentId, workspaceId: id, presetName: "Dev", title: "t", liveStatus: "completed" });
    age(taskId);
    return { workspaceId: id, agentId };
  }

  const pass = (over: Partial<ArchiveSettings> = {}) => planAndArchive({ store, paseo: fake.paseo as never, config, settings: settings(over), state, now: NOW });
  const archivedAt = (taskId: string) => store.db.prepare<[string], { archived_at: string | null }>("SELECT archived_at FROM tasks WHERE id = ?").get(taskId)!.archived_at;
  const board_ = () => domain.listTasks({ limit: 100 }).tasks.map((t) => t.key);

  async function repo() {
    const root = join(dir, `repo-${++n}`);
    await mkdir(root);
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    await writeFile(join(root, "a.txt"), "a\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");
    return root;
  }

  async function worktree(root: string, branch: string, merged: boolean) {
    const path = join(dir, `wt-${++n}`);
    git(root, "worktree", "add", "-q", "-b", branch, path, "main");
    // Content of its own: two branches with the same change in the same second would be one commit.
    await writeFile(join(path, `${branch.replace(/\W/g, "-")}.txt`), `${branch}\n`);
    git(path, "add", ".");
    git(path, "commit", "-qm", "work");
    if (merged) git(root, "merge", "-q", "--no-ff", "-m", "merge", branch);
    return path;
  }

  it("settings: no section — off; a section without mode — dry-run; a mistake is named, the relay still reads", () => {
    expect(archiveSettings(parse())).toEqual({ status: "off" });
    const on = archiveSettings(parse({ archive: {} }));
    expect(on.status === "ok" && on.settings).toMatchObject({ mode: "dry-run", afterDays: 3, untrackedAfterDays: 7, intervalMinutes: 15 });
    expect(archiveSettings(parse({ archive: { mode: "off" } }))).toEqual({ status: "off" });
    const bad = archiveSettings(parse({ archive: { mode: "now" } }));
    expect(bad.status).toBe("invalid");
    expect(bad.status === "invalid" && bad.error).toContain("archive.mode");
  });

  it("58: dry-run only lists — nothing archived, the task stays on the board", async () => {
    const task = card("done");
    const { workspaceId, agentId } = session(task.id);
    const old = session(task.id, { archived: true });
    fake.agents.delete(old.agentId);
    const plan = await pass({ mode: "dry-run" });
    const entry = plan.tasks.find((t) => t.key === task.key)!;
    expect(entry.action).toBe("hide");
    expect(entry.workspaces).toEqual([expect.objectContaining({ workspaceId, outcome: "ready", agentIds: [agentId] }), expect.objectContaining({ workspaceId: old.workspaceId, outcome: "gone" })]);
    expect(fake.archivedAgents).toEqual([]);
    expect(fake.archivedWorkspaces).toEqual([]);
    expect(archivedAt(task.id)).toBeNull();
    expect(board_()).toContain(task.key);
    expect(planText(plan)).toContain(`${task.key} done`);
    // Workspaces archived before are a count, not a line each.
    expect(planText(plan)).toContain("уже в архиве рабочих мест: 1");
    expect(planText(plan)).not.toContain(old.workspaceId);
  });

  it("50, 55: Done longer than afterDays — agents and the local workspace archived without a branch check, task hidden; list --archived shows it", async () => {
    const task = card("done");
    const { workspaceId, agentId } = session(task.id);
    const canceled = card("canceled");
    const plan = await pass({ mode: "live" });
    expect(fake.archivedAgents).toContain(agentId);
    expect(fake.archivedWorkspaces).toEqual([workspaceId]);
    expect(archivedAt(task.id)).toBe(new Date(NOW).toISOString());
    expect(archivedAt(canceled.id)).not.toBeNull();
    expect(plan.totals).toMatchObject({ hide: 2, workspaces: 1 });
    expect(board_()).not.toContain(task.key);
    expect(board_()).not.toContain(canceled.key);
    // Not deleted: show finds it, list --archived lists it.
    expect(domain.getTask({ taskId: task.id }).task?.key).toBe(task.key);
    const listed = await runTasksCli(["list", "--archived", "--json"], store, domain);
    expect(JSON.parse(listed.stdout).tasks.map((t: { key: string }) => t.key).sort()).toEqual([task.key, canceled.key].sort());
    const text = await runTasksCli(["list", "--archived"], store, domain);
    expect(text.stdout).toContain(task.key);
  });

  it("a task closed less than afterDays ago is not touched; a task opened again comes back", async () => {
    const fresh = card("done", new Date(NOW - DAY).toISOString());
    session(fresh.id, {}, {});
    age(fresh.id, new Date(NOW - DAY).toISOString());
    const old = card("done");
    await pass({ mode: "live" });
    expect(archivedAt(fresh.id)).toBeNull();
    expect(archivedAt(old.id)).not.toBeNull();
    domain.updateTask({ taskId: old.id, status: "todo" });
    // Seen at once: the filter reads the status with the column.
    expect(board_()).toContain(old.key);
    await pass({ mode: "live" });
    expect(archivedAt(old.id)).toBeNull();
  });

  it("50: a worktree whose branch is merged and clean is archived", async () => {
    const root = await repo();
    const path = await worktree(root, "feat/x", true);
    const task = card("done");
    const { workspaceId } = session(task.id, { kind: "worktree", dir: path, branch: "feat/x" });
    await pass({ mode: "live" });
    expect(fake.archivedWorkspaces).toEqual([workspaceId]);
    expect(archivedAt(task.id)).not.toBeNull();
  });

  it("51: a branch not merged, or something uncommitted — kept, one comment «не архивировано: причина», the task stays", async () => {
    const root = await repo();
    const unmerged = await worktree(root, "feat/open", false);
    const dirty = await worktree(root, "feat/dirty", true);
    await writeFile(join(dirty, "new.txt"), "x\n");
    const a = card("done");
    const b = card("done");
    const wa = session(a.id, { kind: "worktree", dir: unmerged, branch: "feat/open" });
    const wb = session(b.id, { kind: "worktree", dir: dirty, branch: "feat/dirty" });
    const plan = await pass({ mode: "live" });
    expect(fake.archivedWorkspaces).toEqual([]);
    expect(fake.archivedAgents).toEqual([]);
    expect(plan.tasks.find((t) => t.key === a.key)?.action).toBe("partly");
    expect(plan.tasks.find((t) => t.key === a.key)?.reason).toContain("ветка feat/open не влита в main");
    expect(plan.tasks.find((t) => t.key === b.key)?.reason).toContain("есть незакоммиченное или неотслеженное: 1 файл");
    expect(archivedAt(a.id)).toBeNull();
    expect(board_()).toEqual(expect.arrayContaining([a.key, b.key]));
    const comments = (id: string) => store.tasks.listComments(id).filter((c) => c.body.startsWith("Архив: не архивировано"));
    expect(comments(a.id)).toHaveLength(1);
    expect(comments(a.id)[0]!.body).toContain(`рабочее место ${wa.workspaceId} (worktree, ветка feat/open)`);
    expect(comments(b.id)[0]!.body).toContain(wb.workspaceId);
    // Once per reason: the next pass writes nothing new.
    await pass({ mode: "live" });
    expect(comments(a.id)).toHaveLength(1);
    // Merged later: it goes.
    git(root, "merge", "-q", "--no-ff", "-m", "merge", "feat/open");
    await pass({ mode: "live" });
    expect(fake.archivedWorkspaces).toEqual([wa.workspaceId]);
    expect(archivedAt(a.id)).not.toBeNull();
  });

  it("the base the relay recorded for the task counts as a base", async () => {
    const root = await repo();
    git(root, "branch", "integration/android", "main");
    const path = await worktree(root, "feat/y", false);
    git(root, "checkout", "-q", "integration/android");
    git(root, "merge", "-q", "--no-ff", "-m", "merge", "feat/y");
    git(root, "checkout", "-q", "main");
    const task = card("done");
    const { workspaceId } = session(task.id, { kind: "worktree", dir: path, branch: "feat/y" });
    const run = state.insertRun({ chainId: "factory", role: "executor", taskId: task.id, workspaceId });
    store.db.prepare("UPDATE relay_runs SET ended_at = ?, base_branch = ? WHERE id = ?").run(OLD, "integration/android", run.id);
    await pass({ mode: "live" });
    expect(fake.archivedWorkspaces).toEqual([workspaceId]);
  });

  it("PLG-290: a project's shared branch (projectBases) and the task's «База:» line count; a stand's integration/dev-* never does, not even as the relay's record", async () => {
    const root = await repo();
    git(root, "branch", "integration/android", "main");
    git(root, "branch", "integration/dev-x", "main");
    git(root, "branch", "release/2", "main");
    const accepted = await worktree(root, "dst-53", false);
    const standOnly = await worktree(root, "dst-1-task", false);
    const ownBase = await worktree(root, "dst-9", false);
    const mergeInto = (target: string, branch: string) => {
      git(root, "checkout", "-q", target);
      git(root, "merge", "-q", "--no-ff", "-m", `merge ${branch}`, branch);
      git(root, "checkout", "-q", "main");
    };
    mergeInto("integration/android", "dst-53");
    mergeInto("integration/dev-x", "dst-1-task");
    mergeInto("release/2", "dst-9");
    const a = card("done");
    const b = card("done");
    const c = card("done");
    domain.updateTask({ taskId: c.id, description: "Сделать.\n\nБаза: release/2\n" });
    age(c.id);
    const wa = session(a.id, { kind: "worktree", dir: accepted, branch: "dst-53" });
    const wb = session(b.id, { kind: "worktree", dir: standOnly, branch: "dst-1-task" });
    const wc = session(c.id, { kind: "worktree", dir: ownBase, branch: "dst-9" });
    // The relay once recorded the stand as the base of b: still no base.
    const run = state.insertRun({ chainId: "factory", role: "executor", taskId: b.id, workspaceId: wb.workspaceId });
    store.db.prepare("UPDATE relay_runs SET ended_at = ?, base_branch = ? WHERE id = ?").run(OLD, "integration/dev-x", run.id);
    // Before: master/main only — none goes (the pass of 01.01).
    const before = await pass({ mode: "dry-run" });
    expect(before.tasks.find((t) => t.key === a.key)?.reason).toContain("ветка dst-53 не влита в main");
    const plan = await pass({ mode: "live", projectBases: { PLG: ["integration/android"] }, notBases: ["integration/dev-*"] });
    expect(fake.archivedWorkspaces.sort()).toEqual([wa.workspaceId, wc.workspaceId].sort());
    expect(archivedAt(a.id)).not.toBeNull();
    expect(archivedAt(c.id)).not.toBeNull();
    const kept = plan.tasks.find((t) => t.key === b.key)!;
    expect(kept.action).toBe("partly");
    expect(kept.reason).toContain("ветка dst-1-task не влита в integration/android, main;");
    expect(kept.reason).not.toContain("не влита в integration/dev-x");
    expect(kept.reason).toContain("есть только в стенде: integration/dev-x");
    expect(archivedAt(b.id)).toBeNull();
    // Nothing unmerged was removed: the folder and the branch are there.
    expect(git(standOnly, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("dst-1-task");
  });

  it("PLG-290 §17.3: a closed sub-task of an epic on the board — its merged clean workspace goes, an unmerged one stays; the task stays on the board until the epic", async () => {
    const root = await repo();
    const merged = await worktree(root, "dst-44", true);
    const open = await worktree(root, "dst-45", false);
    const epic = card("in_progress", OLD, { title: "Эпик DST-18" });
    const subMerged = card("done", OLD, { parentTaskId: epic.id });
    const subOpen = card("done", OLD, { parentTaskId: epic.id });
    const wm = session(subMerged.id, { kind: "worktree", dir: merged, branch: "dst-44" });
    const wo = session(subOpen.id, { kind: "worktree", dir: open, branch: "dst-45" });
    const dry = await pass({ mode: "dry-run" });
    expect(dry.tasks.find((t) => t.key === subMerged.key)).toMatchObject({ action: "keep", reason: `подзадача открытого эпика ${epic.key}` });
    expect(dry.tasks.find((t) => t.key === subMerged.key)!.workspaces).toEqual([expect.objectContaining({ workspaceId: wm.workspaceId, outcome: "ready" })]);
    expect(dry.totals.workspaces).toBe(1);
    expect(fake.archivedWorkspaces).toEqual([]);
    const plan = await pass({ mode: "live" });
    expect(fake.archivedWorkspaces).toEqual([wm.workspaceId]);
    expect(fake.archivedAgents).toEqual([wm.agentId]);
    expect(plan.totals).toMatchObject({ workspaces: 1, hide: 0 });
    // The task itself stays on the board: the epic counts it.
    expect(archivedAt(subMerged.id)).toBeNull();
    expect(board_()).toEqual(expect.arrayContaining([subMerged.key, subOpen.key]));
    const kept = plan.tasks.find((t) => t.key === subOpen.key)!;
    expect(kept.action).toBe("keep");
    expect(kept.reason).toContain(`подзадача открытого эпика ${epic.key}; ${wo.workspaceId}: ветка dst-45 не влита в main`);
    const notes = store.tasks.listComments(subOpen.id).filter((c) => c.body.startsWith("Архив: не архивировано"));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain("Задача на доске, пока на ней эпик");
    expect(isDir(open)).toBe(true);
    // The epic closed with all its sub-tasks: they go together.
    domain.updateTask({ taskId: epic.id, status: "done" });
    age(epic.id);
    git(root, "merge", "-q", "--no-ff", "-m", "merge", "dst-45");
    await pass({ mode: "live" });
    for (const t of [epic, subMerged, subOpen]) expect(archivedAt(t.id)).not.toBeNull();
    expect(fake.archivedWorkspaces).toEqual([wm.workspaceId, wo.workspaceId]);
  });

  it("settings: projectBases and notBases are read; a pattern is a whole short name, origin/ or not", async () => {
    const { branchPattern } = await import("../server/fork/archive");
    const on = archiveSettings(parse({ archive: { projectBases: { DST: ["integration/android"] }, notBases: ["integration/dev-*"] } }));
    expect(on.status === "ok" && on.settings).toMatchObject({ projectBases: { DST: ["integration/android"] }, notBases: ["integration/dev-*"] });
    expect(archiveSettings(parse({ archive: { projectBases: { DST: "integration/android" } } })).status).toBe("invalid");
    const stand = branchPattern(["integration/dev-*"]);
    expect(stand("integration/dev-dst-1")).toBe(true);
    expect(stand("origin/integration/dev-dst-63-dst-52")).toBe(true);
    expect(stand("integration/android")).toBe(false);
    expect(stand("x/integration/dev-1")).toBe(false);
    expect(branchPattern(["a.b"])("axb")).toBe(false);
  });

  it("52: waiting tasks (task_blocks, relay_resume, waiting), the chain's home, an epic with open sub-tasks and its sub-tasks — not touched", async () => {
    const home = store.tasks.getTaskByKey("PLG-1")!;
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(home.id);
    age(home.id);
    const blocker = card("done");
    const waiter = card("todo");
    store.db.prepare("INSERT INTO task_blocks (task_id, blocker_id, blocker_key, created_at) VALUES (?, ?, ?, ?)").run(waiter.id, blocker.id, blocker.key, OLD);
    const resumed = card("done");
    store.db.prepare("INSERT INTO relay_resume (task_id, reason, created_at) VALUES (?, 'waiting', ?)").run(resumed.id, OLD);
    const epic = card("done", OLD, { title: "Эпик" });
    const sub = card("done", OLD, { parentTaskId: epic.id });
    card("todo", OLD, { parentTaskId: epic.id });
    const waiting = card("done");
    const label = store.tasks.createLabel({ projectId: projectId(), name: "waiting", color: "gray" });
    store.db.prepare("INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)").run(waiting.id, label.id);
    const ws = session(blocker.id);
    const plan = await pass({ mode: "live" });
    const reason = (key: string) => plan.tasks.find((t) => t.key === key)?.reason;
    expect(reason(home.key)).toBe("дом цепочки эстафеты");
    expect(reason(blocker.key)).toContain("task_blocks");
    expect(reason(resumed.key)).toContain("relay_resume");
    expect(reason(waiting.key)).toBe("ждёт (waiting)");
    expect(reason(epic.key)).toContain("эпик: открытые подзадачи");
    expect(reason(sub.key)).toBe(`подзадача эпика ${epic.key}, он ещё на доске`);
    expect(fake.archivedWorkspaces).not.toContain(ws.workspaceId);
    for (const t of [home, blocker, resumed, waiting, epic, sub]) expect(archivedAt(t.id)).toBeNull();
  });

  it("a sub-task of an open epic stays; an epic closed with all its sub-tasks goes with them", async () => {
    const open = card("in_progress", OLD, { title: "Эпик открыт" });
    const subOpen = card("done", OLD, { parentTaskId: open.id });
    const closed = card("done", OLD, { title: "Эпик закрыт" });
    const subs = [card("done", OLD, { parentTaskId: closed.id }), card("canceled", OLD, { parentTaskId: closed.id })];
    const plan = await pass({ mode: "live" });
    expect(plan.tasks.find((t) => t.key === subOpen.key)?.reason).toBe(`подзадача открытого эпика ${open.key}`);
    expect(archivedAt(subOpen.id)).toBeNull();
    for (const t of [closed, ...subs]) expect(archivedAt(t.id)).not.toBeNull();
  });

  it("a workspace with a live agent, or one another open task needs, stays", async () => {
    const busy = card("done");
    const live = session(busy.id, {}, { status: "running" });
    const shared = card("done");
    const open = card("in_progress");
    const ws = session(shared.id);
    store.tasks.upsertTaskThread({ taskId: open.id, threadId: "agent-open", workspaceId: ws.workspaceId, presetName: "Dev", title: "t", liveStatus: "working" });
    const plan = await pass({ mode: "live" });
    expect(plan.tasks.find((t) => t.key === busy.key)?.reason).toContain(`в нём работает агент ${live.agentId}`);
    expect(plan.tasks.find((t) => t.key === shared.key)?.reason).toContain(`рабочее место нужно задаче ${open.key} (in_progress)`);
    expect(fake.archivedWorkspaces).toEqual([]);
    expect(fake.archivedAgents).toEqual([]);
  });

  it("53: every workspace of the task — of its threads, its relay runs and its child agents", async () => {
    const task = card("done");
    const thread = session(task.id);
    // A relay run's own workspace (a reviewer's copy).
    fake.workspaces.set("ws-run", { kind: "directory", dir, archived: false, activityAt: OLD });
    const run = state.insertRun({ chainId: "factory", role: "reviewer", taskId: task.id, agentId: "agent-reviewer", workspaceId: "ws-run" });
    store.db.prepare("UPDATE relay_runs SET ended_at = ? WHERE id = ?").run(OLD, run.id);
    // A child of the thread's agent in a workspace of its own.
    fake.workspaces.set("ws-child", { kind: "directory", dir, archived: false, activityAt: OLD });
    fake.agents.set("agent-child", { id: "agent-child", status: "idle", workspaceId: "ws-child", updatedAt: OLD, archivedAt: null, pendingPermissions: [] });
    store.tasks.recordAgentParent("agent-child", thread.agentId);
    await pass({ mode: "live" });
    expect(fake.archivedWorkspaces.sort()).toEqual([thread.workspaceId, "ws-child", "ws-run"].sort());
    expect(fake.archivedAgents).toEqual(expect.arrayContaining([thread.agentId, "agent-child"]));
    expect(archivedAt(task.id)).not.toBeNull();
  });

  it("56: Paseo refuses the archive (no force) — the workspace stays, its words are the reason", async () => {
    const task = card("done");
    const { workspaceId } = session(task.id);
    fake.refuse.set(workspaceId, "Workspace has running terminals");
    const plan = await pass({ mode: "live" });
    expect(plan.tasks.find((t) => t.key === task.key)?.reason).toContain("Paseo не архивировал: Workspace has running terminals");
    expect(archivedAt(task.id)).toBeNull();
    expect(store.tasks.listComments(task.id).some((c) => c.body.includes("Paseo не архивировал"))).toBe(true);
  });

  it("57: a workspace of no task — local, quiet longer than untrackedAfterDays, no live agent — archived; a worktree or a fresh one never", async () => {
    fake.workspaces.set("ws-quiet", { kind: "directory", dir, archived: false, activityAt: OLD });
    fake.agents.set("agent-quiet", { id: "agent-quiet", status: "closed", workspaceId: "ws-quiet", updatedAt: OLD, archivedAt: null, pendingPermissions: [] });
    fake.workspaces.set("ws-fresh", { kind: "directory", dir, archived: false, activityAt: new Date(NOW - DAY).toISOString() });
    fake.workspaces.set("ws-tree", { kind: "worktree", dir, archived: false, activityAt: OLD });
    fake.workspaces.set("ws-pinned", { kind: "directory", dir, archived: false, activityAt: OLD, pinnedAt: OLD });
    fake.workspaces.set("ws-busy", { kind: "directory", dir, archived: false, activityAt: OLD });
    fake.agents.set("agent-busy", { id: "agent-busy", status: "running", workspaceId: "ws-busy", updatedAt: OLD, archivedAt: null, pendingPermissions: [] });
    // The owner's own chats stay (untrackedKeepDirs).
    await mkdir(join(dir, "chats", "a"), { recursive: true });
    fake.workspaces.set("ws-chat", { kind: "directory", dir: join(dir, "chats", "a"), archived: false, activityAt: OLD });
    const dry = await pass({ mode: "dry-run", untrackedKeepDirs: [join(dir, "chats")] });
    expect(dry.untracked.map((u) => [u.workspaceId, u.outcome])).toEqual([["ws-quiet", "ready"], ["ws-busy", "kept"]]);
    expect(fake.archivedWorkspaces).toEqual([]);
    await pass({ mode: "live", untrackedKeepDirs: [join(dir, "chats/")] });
    expect(fake.archivedWorkspaces).toEqual(["ws-quiet"]);
    expect(fake.archivedAgents).toEqual(["agent-quiet"]);
  });

  it("archiveTaskWorkspace alone (for «влить и закрыть»): an agent of another task keeps the workspace", async () => {
    fake.workspaces.set("ws-x", { kind: "directory", dir, archived: false, activityAt: OLD });
    const agents = [{ id: "stranger", status: "idle", workspaceId: "ws-x", updatedAt: OLD, pending: false, title: null }];
    const kept = await archiveTaskWorkspace(fake.paseo as never, { workspaceId: "ws-x", ownAgentIds: new Set(), agents, bases: ["main"], dryRun: false });
    expect(kept).toMatchObject({ outcome: "kept", reason: expect.stringContaining("агент не этой задачи") });
    const gone = await archiveTaskWorkspace(fake.paseo as never, { workspaceId: "ws-none", ownAgentIds: new Set(), agents: [], bases: ["main"], dryRun: false });
    expect(gone.outcome).toBe("gone");
  });

  it("the pass from relay.json writes the list, a feed line when it changes, and `relay archive` prints it", async () => {
    await writeFile(join(dir, "relay.json"), JSON.stringify({ ...board, archive: { afterDays: 3 } }));
    const task = card("done");
    session(task.id);
    const deps = { store, getPaseo: () => fake.paseo as never, state, now: () => NOW };
    const first = await runArchivePass(deps);
    expect(first.status === "ok" && first.plan.mode).toBe("dry-run");
    await runArchivePass(deps);
    const events = state.listEvents({ limit: 10 }).filter((e) => e.type === "archive");
    expect(events).toHaveLength(1);
    expect(events[0]!.text).toContain("Архив (dry-run, закрытые дольше 3 дн.): скрыть задач: 1");
    expect(events[0]!.dryRun).toBe(true);
    const cli = await runTasksCli(["relay", "archive"], store, domain);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain(task.key);
    expect(fake.archivedWorkspaces).toEqual([]);
  });

  // ── PLG-319: at once when a task closes ──────────────────────────────
  const JUST = new Date(NOW - 60_000).toISOString();
  const closeNow = (over: Partial<ArchiveSettings> = {}, at = NOW) => archiveClosedNow({ store, paseo: fake.paseo as never, config, settings: settings({ mode: "live", ...over }), state, now: at });
  const archiveEvents = () => state.listEvents({ limit: 50 }).filter((e) => e.type === "archive");

  it("PLG-319: Done or Canceled a minute ago — its agents and local workspace go at once, the task stays in Done; one feed line; the next check adds nothing", async () => {
    const done = card("done", JUST);
    const a = session(done.id);
    age(done.id, JUST);
    fake.agents.set("agent-loose", { id: "agent-loose", status: "closed", workspaceId: null, updatedAt: JUST, archivedAt: null, pendingPermissions: [] });
    store.tasks.upsertTaskThread({ taskId: done.id, threadId: "agent-loose", workspaceId: null, presetName: "Dev", title: "t", liveStatus: "completed" });
    age(done.id, JUST);
    const canceled = card("canceled", JUST);
    const c = session(canceled.id);
    age(canceled.id, JUST);
    const result = await closeNow();
    expect(fake.archivedWorkspaces.sort()).toEqual([a.workspaceId, c.workspaceId].sort());
    expect(fake.archivedAgents).toEqual(expect.arrayContaining([a.agentId, c.agentId, "agent-loose"]));
    expect(result.settled.map((e) => e.key).sort()).toEqual([done.key, canceled.key].sort());
    expect(archivedAt(done.id)).toBeNull();
    expect(board_()).toEqual(expect.arrayContaining([done.key, canceled.key]));
    const lines = archiveEvents();
    expect(lines).toHaveLength(2);
    expect(lines.find((e) => e.taskKey === done.key)!.text).toBe(`${done.key} Done → архив сразу: рабочих мест 1, агентов 2. Задача в Done, скроется через 3 дн.`);
    expect(lines.find((e) => e.taskKey === canceled.key)!.text).toContain(`${canceled.key} Canceled → архив сразу: рабочих мест 1, агентов 1`);
    await closeNow();
    expect(archiveEvents()).toHaveLength(2);
    // The pass after afterDays hides it, as before.
    await pass({ mode: "live" });
    expect(archivedAt(done.id)).toBeNull();
    const later = NOW + 4 * DAY;
    await planAndArchive({ store, paseo: fake.paseo as never, config, settings: settings({ mode: "live" }), state, now: later });
    expect(archivedAt(done.id)).not.toBeNull();
  });

  it("PLG-319: an agent still at work (finishing its report) keeps its workspace — tried again until it ends; the relay's open run too", async () => {
    const task = card("done", JUST);
    const w = session(task.id, {}, { status: "running" });
    age(task.id, JUST);
    const first = await closeNow();
    expect(first.waiting).toEqual([{ key: task.key, reason: expect.stringContaining(`в нём работает агент ${w.agentId}`) }]);
    expect(fake.archivedWorkspaces).toEqual([]);
    expect(archiveEvents()).toHaveLength(0);
    fake.agents.get(w.agentId)!.status = "idle";
    const second = await closeNow();
    expect(second.settled.map((e) => e.key)).toEqual([task.key]);
    expect(fake.archivedWorkspaces).toEqual([w.workspaceId]);
    // The relay's run not closed yet: waits with no call to Paseo.
    const other = card("done", JUST);
    const o = session(other.id);
    age(other.id, JUST);
    const run = state.insertRun({ chainId: "factory", role: "reviewer", taskId: other.id, agentId: o.agentId, workspaceId: o.workspaceId });
    expect((await closeNow()).waiting.map((x) => x.key)).toEqual([other.key]);
    expect(fake.archivedWorkspaces).not.toContain(o.workspaceId);
    state.closeRun(run.id, "done", {});
    await closeNow();
    expect(fake.archivedWorkspaces).toContain(o.workspaceId);
  });

  it("PLG-319: a worktree goes only merged and clean; unmerged or dirty stays — comment, feed line «оставлено», `relay archive` lists it with the reason", async () => {
    const root = await repo();
    const merged = await worktree(root, "plg-1-a", true);
    const open = await worktree(root, "plg-2-b", false);
    const dirty = await worktree(root, "plg-3-c", true);
    await writeFile(join(dirty, "x.txt"), "x\n");
    const a = card("done", JUST);
    const b = card("done", JUST);
    const c = card("done", JUST);
    const wa = session(a.id, { kind: "worktree", dir: merged, branch: "plg-1-a" });
    const wb = session(b.id, { kind: "worktree", dir: open, branch: "plg-2-b" });
    const wc = session(c.id, { kind: "worktree", dir: dirty, branch: "plg-3-c" });
    for (const t of [a, b, c]) age(t.id, JUST);
    await writeFile(join(dir, "relay.json"), JSON.stringify({ ...board, archive: { mode: "live" } }));
    await closeNow();
    expect(fake.archivedWorkspaces).toEqual([wa.workspaceId]);
    expect(isDir(open)).toBe(true);
    expect(isDir(dirty)).toBe(true);
    expect(fake.archivedAgents).toEqual([wa.agentId]);
    const lineB = archiveEvents().find((e) => e.taskKey === b.key)!.text;
    expect(lineB).toContain(`${b.key} Done → архив сразу: рабочих мест 0, агентов 0; оставлено: ${wb.workspaceId} (worktree, ветка plg-2-b) — ветка plg-2-b не влита в main`);
    expect(lineB).toContain("Список: paseo-tasks relay archive.");
    expect(store.tasks.listComments(c.id).filter((x) => x.body.startsWith("Архив: не архивировано"))).toHaveLength(1);
    const cli = await runTasksCli(["relay", "archive"], store, domain);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain("Сразу при закрытии — рабочие места оставлены (2):");
    expect(cli.stdout).toContain(`${wb.workspaceId} worktree plg-2-b`);
    expect(cli.stdout).toContain("есть незакоммиченное или неотслеженное: 1 файл");
    expect(cli.stdout).toContain(wc.workspaceId);
    const json = JSON.parse((await runTasksCli(["relay", "archive", "--json"], store, domain)).stdout);
    expect(json.closedNow.map((e: { key: string }) => e.key).sort()).toEqual([b.key, c.key].sort());
    // Reopened: it leaves the list.
    domain.updateTask({ taskId: b.id, status: "todo" });
    expect((await runTasksCli(["relay", "archive"], store, domain)).stdout).not.toContain(wb.workspaceId);
  });

  it("PLG-319: not at once — an epic with open sub-tasks and its lead, a workspace another open task shares, the owner's own chats, waiting tasks", async () => {
    const epic = card("done", JUST, { title: "Эпик" });
    const lead = session(epic.id);
    card("todo", OLD, { parentTaskId: epic.id });
    age(epic.id, JUST);
    const shared = card("done", JUST);
    const open = card("in_progress");
    const ws = session(shared.id);
    store.tasks.upsertTaskThread({ taskId: open.id, threadId: "agent-open", workspaceId: ws.workspaceId, presetName: "Dev", title: "t", liveStatus: "working" });
    age(shared.id, JUST);
    await mkdir(join(dir, "chats", "owner"), { recursive: true });
    const chat = card("done", JUST);
    const wchat = session(chat.id, { dir: join(dir, "chats", "owner") });
    age(chat.id, JUST);
    const waiting = card("done", JUST);
    const wwait = session(waiting.id);
    store.db.prepare("INSERT INTO relay_resume (task_id, reason, created_at) VALUES (?, 'waiting', ?)").run(waiting.id, JUST);
    age(waiting.id, JUST);
    await closeNow({ untrackedKeepDirs: [join(dir, "chats")] });
    expect(fake.archivedWorkspaces).toEqual([]);
    expect(fake.archivedAgents).toEqual([]);
    const text = (key: string) => archiveEvents().find((e) => e.taskKey === key)?.text ?? "";
    expect(text(epic.key)).toBe("");
    expect(text(waiting.key)).toBe("");
    expect(text(shared.key)).toContain(`рабочее место нужно задаче ${open.key} (in_progress)`);
    expect(text(chat.key)).toContain(`личная папка владельца (untrackedKeepDirs: ${join(dir, "chats")})`);
    for (const id of [lead.workspaceId, wwait.workspaceId, wchat.workspaceId]) expect(fake.workspaces.get(id)!.archived).toBe(false);
    // The open task closes too: the shared workspace goes with it.
    domain.updateTask({ taskId: open.id, status: "done" });
    await closeNow({ untrackedKeepDirs: [join(dir, "chats")] });
    expect(fake.archivedWorkspaces).toEqual([ws.workspaceId]);
    // The wait ends after the closing (the code resolves task_blocks, relay_resume goes): archived then, not skipped.
    store.db.prepare("DELETE FROM relay_resume WHERE task_id = ?").run(waiting.id);
    await closeNow({ untrackedKeepDirs: [join(dir, "chats")] });
    expect(fake.archivedWorkspaces).toEqual([ws.workspaceId, wwait.workspaceId]);
  });

  it("PLG-319: opened again and closed again — looked at again; older closings, dry-run and onClose false are left to the pass", async () => {
    const task = card("done", JUST);
    const first = session(task.id);
    age(task.id, JUST);
    await closeNow();
    expect(fake.archivedWorkspaces).toEqual([first.workspaceId]);
    // Back in work: a new executor in a new workspace (the archived one is not the card's live one).
    domain.updateTask({ taskId: task.id, status: "in_progress" });
    const second = session(task.id);
    const at = new Date(NOW + 3_600_000).toISOString();
    domain.updateTask({ taskId: task.id, status: "done" });
    age(task.id, at);
    await closeNow({}, NOW + 3_660_000);
    expect(fake.archivedWorkspaces).toEqual([first.workspaceId, second.workspaceId]);
    expect(archiveEvents().filter((e) => e.taskKey === task.key)).toHaveLength(2);
    const old = card("done", OLD);
    const o = session(old.id);
    const fresh = card("done", JUST);
    const f = session(fresh.id);
    age(fresh.id, JUST);
    await closeNow({ mode: "dry-run" });
    await closeNow({ onClose: false });
    expect(fake.archivedWorkspaces).not.toContain(f.workspaceId);
    await closeNow();
    expect(fake.archivedWorkspaces).toContain(f.workspaceId);
    expect(fake.archivedWorkspaces).not.toContain(o.workspaceId);
  });

  it("PLG-319: the timer checks closings between passes (relay.json live, onClose on by default)", async () => {
    await writeFile(join(dir, "relay.json"), JSON.stringify({ ...board, archive: { mode: "live" } }));
    const task = card("done", new Date(Date.now() - 60_000).toISOString());
    const w = session(task.id);
    age(task.id, new Date(Date.now() - 60_000).toISOString());
    const stop = startArchive({ store, getPaseo: () => fake.paseo as never, state, firstDelayMs: 3_600_000, tickMs: 10 });
    try {
      for (let i = 0; i < 100 && fake.archivedWorkspaces.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    } finally {
      stop();
    }
    expect(fake.archivedWorkspaces).toEqual([w.workspaceId]);
    expect(archivedAt(task.id)).toBeNull();
  });
});
