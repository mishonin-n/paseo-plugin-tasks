// Fork tests (FORK.md): «влить и закрыть» (PLG-161, design §17.2). Real SQLite store and real git
// repositories with worktrees; a fake Paseo daemon; the tests of the project are a fake or a real shell.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { createMergeRunner, mergeAndClose, mergeSettings, prepareMerge, registerMergeRunner, runShellTests, type RunTests } from "../server/fork/merge-close";
import { executorInstructions } from "../server/relay/prompts";
import { mergeCloseLine } from "../client/merge-close-logic";
import { createRelayState, type RelayState } from "../server/relay/state";
import { openTasksDatabase } from "../server/sqlite";

type Agent = { id: string; status: string; workspaceId: string | null; updatedAt: string; archivedAt: string | null; pendingPermissions: unknown[] };
type Ws = { kind: string; dir: string; archived: boolean; branch?: string };

const OLD = "2026-12-20T09:00:00.000Z";

function fakePaseo() {
  const agents = new Map<string, Agent>();
  const workspaces = new Map<string, Ws>();
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const paseo = {
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => {
          const ws = workspaces.get(id);
          if (!ws) return null;
          return { id, workspaceDirectory: ws.dir, projectRootPath: ws.dir, workspaceKind: ws.kind, name: ws.branch ?? "ws", title: null, worktreeSlug: ws.branch ?? null, archivingAt: null, archivedAt: ws.archived ? OLD : null, status: "done", activityAt: OLD, pinnedAt: null, gitRuntime: ws.branch ? { currentBranch: ws.branch } : null };
        },
      }),
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      archive: async (id: string) => {
        archivedWorkspaces.push(id);
        const ws = workspaces.get(id);
        if (ws) ws.archived = true;
        return { requestId: "r", workspaceId: id, archivedAt: OLD, error: null };
      },
    },
    agents: {
      list: async () => ({ entries: [...agents.values()].filter((a) => !a.archivedAt).map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id: string) => ({
        archive: async () => {
          const agent = agents.get(id);
          if (agent) agent.archivedAt = OLD;
          archivedAgents.push(id);
          return { archivedAt: OLD };
        },
      }),
    },
  };
  return { paseo, agents, workspaces, archivedAgents, archivedWorkspaces };
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
}

describe("PLG-161: «влить и закрыть»", () => {
  let dir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let state: RelayState;
  let fake: ReturnType<typeof fakePaseo>;
  let n = 0;
  let testCalls: { command: string; cwd: string; files: string[] }[] = [];
  let testExit = 0;
  const fakeTests: RunTests = async (command, cwd) => {
    testCalls.push({ command, cwd, files: execFileSync("git", ["-C", cwd, "ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean) });
    return { code: testExit, output: testExit === 0 ? "ok\n" : "FAIL test/a.test.ts > a\nexpected 1 to be 2\n", timedOut: false, ms: 1200 };
  };

  const board = { version: 2, id: "factory", mode: "live", projects: ["PLG"], homeTask: "PLG-1", presets: { executor: "Dev", reviewers: ["Review"], handoff: "Handoff" } };
  const relayJson = (merge: Record<string, unknown> = {}) => writeFile(join(dir, "relay.json"), JSON.stringify({ ...board, merge: { author: { name: "Nik", email: "nik@aorus.home" }, ...merge } }));

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tasks-merge-"));
    store = createApiStore(openTasksDatabase(join(dir, "tasks.db")), dir);
    domain = createDomainHandlers(store, () => null);
    state = createRelayState(store.db);
    fake = fakePaseo();
    n = 0;
    testCalls = [];
    testExit = 0;
    const project = domain.createProject({ name: "PLG", prefix: "PLG", color: "blue", linkedBbProjectId: "prj_demo" }).project;
    domain.createTask({ projectId: project.id, title: "Дом", status: "backlog" });
    await relayJson();
  });

  afterEach(async () => {
    registerMergeRunner(null);
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const projectId = () => store.tasks.listProjects()[0]!.id;
  const labelId = (name: string) => store.tasks.listLabels(projectId()).find((l) => l.name === name)?.id ?? store.tasks.createLabel({ projectId: projectId(), name, color: "gray" }).id;
  const labels = (taskId: string) => store.tasks.listLabelsForTask(taskId).map((l) => l.name).sort();
  const comments = (taskId: string) => store.tasks.listComments(taskId).filter((c) => c.authorName === "Влить и закрыть" && c.body.startsWith("Влить и закрыть (")).map((c) => c.body);
  const deps = () => ({ store, domain, paseo: fake.paseo as never, runTests: fakeTests });

  async function repo(): Promise<string> {
    const root = join(dir, `repo-${++n}`);
    await mkdir(root);
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    await writeFile(join(root, "a.txt"), "a\n");
    // A test script: `npm test` is the tests when relay.json names none.
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "vitest run" } }));
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");
    return root;
  }

  // A task with `code` (unless told), its worktree branched from main with one commit, an idle agent in it.
  async function codeTask(root: string, opts: { label?: string | null; description?: string; status?: "in_review" | "done" | "todo" } = {}) {
    const branch = `plg-${++n}`;
    const path = join(dir, `wt-${n}`);
    git(root, "worktree", "add", "-q", "-b", branch, path, "main");
    await writeFile(join(path, `${branch}.txt`), `${branch}\n`);
    git(path, "add", ".");
    git(path, "commit", "-qm", "work");
    const label = opts.label === undefined ? "code" : opts.label;
    const created = domain.createTask({ projectId: projectId(), title: `Задача ${n}`, status: opts.status ?? "in_review", description: opts.description ?? "Сделать.\n\nБаза: main", labelIds: label ? [labelId(label)] : [] });
    if (!created.ok) throw new Error("task");
    const workspaceId = `ws-${n}`;
    fake.workspaces.set(workspaceId, { kind: "worktree", dir: path, archived: false, branch });
    const agentId = `agent-${n}`;
    fake.agents.set(agentId, { id: agentId, status: "idle", workspaceId, updatedAt: OLD, archivedAt: null, pendingPermissions: [] });
    store.tasks.upsertTaskThread({ taskId: created.task.id, threadId: agentId, workspaceId, presetName: "Dev", title: "t", liveStatus: "completed" });
    return { task: created.task, branch, path, workspaceId, agentId };
  }

  it("settings: defaults, and a mistake is named", () => {
    expect(mergeSettings(null)).toEqual({ status: "ok", settings: { label: "code", testTimeoutMinutes: 30, repos: {} } });
    const bad = mergeSettings({ merge: { repos: { "/x": { tests: "" } } } });
    expect(bad.status).toBe("invalid");
  });

  it("merges into the base checked out in the main folder, runs the tests on the merged state, Done, archives the worktree, no push", async () => {
    const root = await repo();
    await relayJson({ repos: { [root]: { tests: "npm run check" } } });
    const { task, branch, path, workspaceId, agentId } = await codeTask(root);
    const head = git(path, "rev-parse", "HEAD");
    const result = await mergeAndClose(deps(), task.id, "владелец, кнопка");
    expect(result.kind).toBe("merged");
    // The tests ran in the task's worktree with the repository's command.
    expect(testCalls).toEqual([{ command: "npm run check", cwd: path, files: expect.arrayContaining(["a.txt", `${branch}.txt`]) }]);
    // A merge commit in main (two parents), the main folder moved with it and is clean.
    expect(git(root, "rev-parse", "HEAD^2")).toBe(head);
    expect(git(root, "log", "-1", "--format=%s %an")).toBe(`Merge branch '${branch}' into main (${task.key}) Nik`);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(store.tasks.getTask(task.id)!.status).toBe("done");
    expect(fake.archivedWorkspaces).toEqual([workspaceId]);
    expect(fake.archivedAgents).toContain(agentId);
    const [body] = comments(task.id);
    expect(body).toContain(`ветка ${branch} влита в main (строка «База:» в описании)`);
    expect(body).toContain("Push не делался");
    // No remote was ever touched.
    expect(git(root, "remote")).toBe("");
  });

  it("a base checked out nowhere: the merge commit is written without a checkout and moves the ref only from where it was", async () => {
    const root = await repo();
    git(root, "switch", "-q", "-c", "other");
    const { task, path } = await codeTask(root);
    const before = git(root, "rev-parse", "main");
    const result = await mergeAndClose(deps(), task.id, "CLI");
    expect(result.kind).toBe("merged");
    expect(git(root, "rev-parse", "main^1")).toBe(before);
    expect(git(root, "rev-parse", "main^2")).toBe(git(path, "rev-parse", "HEAD"));
    // The folder on `other` stays as it was; without merge.repos the tests are the package's `npm test`.
    expect(testCalls[0]!.command).toBe("npm test");
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("other");
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it("the base moved: the base goes into the branch first and the tests see both", async () => {
    const root = await repo();
    const { task, branch, path } = await codeTask(root);
    await writeFile(join(root, "b.txt"), "b\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base moved");
    const result = await mergeAndClose(deps(), task.id, "CLI");
    expect(result.kind).toBe("merged");
    expect(testCalls[0]!.files).toEqual(expect.arrayContaining(["a.txt", "b.txt", `${branch}.txt`]));
    expect(git(path, "log", "-1", "--format=%s")).toBe(`Merge branch 'main' into ${branch} (${task.key}: влить и закрыть)`);
    expect(git(root, "rev-parse", "main^2")).toBe(git(path, "rev-parse", "HEAD"));
  });

  it("a conflict: nothing merged, the branch as it was, a comment with the files, the task back to its executor", async () => {
    const root = await repo();
    const { task, path, workspaceId } = await codeTask(root);
    await writeFile(join(path, "a.txt"), "task\n");
    git(path, "commit", "-qam", "task edits a");
    await writeFile(join(root, "a.txt"), "base\n");
    git(root, "commit", "-qam", "base edits a");
    const head = git(path, "rev-parse", "HEAD");
    const main = git(root, "rev-parse", "main");
    const result = await mergeAndClose(deps(), task.id, "владелец, кнопка");
    expect(result.kind).toBe("failed");
    expect(testCalls).toEqual([]);
    expect(git(path, "rev-parse", "HEAD")).toBe(head);
    expect(git(path, "status", "--porcelain")).toBe("");
    expect(git(root, "rev-parse", "main")).toBe(main);
    const current = store.tasks.getTask(task.id)!;
    expect(current.status).toBe("todo");
    expect(labels(task.id)).toEqual(["code", "rework"]);
    const [body] = comments(task.id);
    expect(body).toMatch(/не влито — конфликт ветки .* с main/);
    expect(body).toContain("- `a.txt`");
    // The relay carries the executor on in the same workspace, the comment is the remarks.
    const resume = state.listResumes().find((r) => r.taskId === task.id)!;
    expect(resume).toMatchObject({ reason: "merge", workspaceId });
    expect(resume.note).toBe(store.tasks.listComments(task.id).find((c) => c.authorName === "Влить и закрыть")!.id);
    expect(executorInstructions({ chain: "factory", key: task.key, skill: "s", resume: { reason: "merge", reportCommentId: null, note: resume.note, sameWorkspace: true } })).toContain("«влить и закрыть» не влило ветку");
    expect(fake.archivedWorkspaces).toEqual([]);
  });

  it("red tests: nothing in the base, the base taken into the branch is taken back, the output's tail in the comment", async () => {
    const root = await repo();
    const { task, path } = await codeTask(root);
    await writeFile(join(root, "b.txt"), "b\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base moved");
    const head = git(path, "rev-parse", "HEAD");
    const main = git(root, "rev-parse", "main");
    testExit = 1;
    const result = await mergeAndClose(deps(), task.id, "CLI");
    expect(result.kind).toBe("failed");
    expect(git(path, "rev-parse", "HEAD")).toBe(head);
    expect(git(root, "rev-parse", "main")).toBe(main);
    expect(store.tasks.getTask(task.id)!.status).toBe("todo");
    const [body] = comments(task.id);
    expect(body).toContain("тесты красные (код выхода 1) после слияния с main (слияние отменено, ветка как была)");
    expect(body).toContain("expected 1 to be 2");
  });

  // PLG-178: the base moved while the tests ran — the tested pair is gone, so nothing goes into the base.
  // The fake tests commit onto main: in the folder where main is checked out, or straight into the ref.
  const movingBase = (root: string, checkedOut: boolean): RunTests => async (command, cwd, ms) => {
    const result = await fakeTests(command, cwd, ms);
    if (checkedOut) {
      await writeFile(join(root, "c.txt"), "c\n");
      git(root, "add", "c.txt");
      git(root, "commit", "-qm", "base moved during the tests");
    } else {
      const commit = git(root, "commit-tree", git(root, "rev-parse", "main^{tree}"), "-p", "main", "-m", "base moved during the tests");
      git(root, "update-ref", "refs/heads/main", commit);
    }
    return result;
  };
  const isAncestor = (root: string, a: string, b: string) => {
    try {
      git(root, "merge-base", "--is-ancestor", a, b);
      return true;
    } catch {
      return false;
    }
  };
  const BASE_MOVED = "База изменилась, пока шли тесты, — нажмите «влить и закрыть» ещё раз";

  it("PLG-178: the base checked out in the main folder moved during the tests — refused, the base and the branch untouched, a comment, the status kept", async () => {
    const root = await repo();
    const { task, path } = await codeTask(root);
    const head = git(path, "rev-parse", "HEAD");
    const result = await mergeAndClose({ ...deps(), runTests: movingBase(root, true) }, task.id, "владелец, кнопка");
    expect(result).toMatchObject({ kind: "refused", key: task.key });
    expect(testCalls).toHaveLength(1);
    // main is where the other commit put it: the task's branch is not in it.
    expect(git(root, "log", "-1", "--format=%s", "main")).toBe("base moved during the tests");
    expect(isAncestor(root, head, "main")).toBe(false);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(path, "rev-parse", "HEAD")).toBe(head);
    expect(store.tasks.getTask(task.id)!.status).toBe("in_review");
    expect(labels(task.id)).toEqual(["code"]);
    expect(state.listResumes().find((r) => r.taskId === task.id)).toBeUndefined();
    expect(fake.archivedWorkspaces).toEqual([]);
    const [body] = comments(task.id);
    expect(body).toContain(BASE_MOVED);
    expect(body).toContain("ничего не менялось");
  });

  it("PLG-178: the base checked out nowhere moved during the tests after it was merged into the branch — refused, the ref untouched, the branch back where it was", async () => {
    const root = await repo();
    git(root, "switch", "-q", "-c", "other");
    const { task, path } = await codeTask(root);
    // The base moved before the button too: it goes into the branch first, and that is taken back.
    const b = git(root, "commit-tree", git(root, "rev-parse", "main^{tree}"), "-p", "main", "-m", "base moved before");
    git(root, "update-ref", "refs/heads/main", b);
    const head = git(path, "rev-parse", "HEAD");
    const result = await mergeAndClose({ ...deps(), runTests: movingBase(root, false) }, task.id, "CLI");
    expect(result.kind).toBe("refused");
    expect(git(root, "log", "-1", "--format=%s", "main")).toBe("base moved during the tests");
    expect(git(root, "rev-parse", "main^")).toBe(b);
    expect(isAncestor(root, head, "main")).toBe(false);
    expect(git(path, "rev-parse", "HEAD")).toBe(head);
    expect(git(path, "status", "--porcelain")).toBe("");
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("other");
    expect(store.tasks.getTask(task.id)!.status).toBe("in_review");
    expect(comments(task.id)[0]).toContain(BASE_MOVED);
  });

  it("PLG-178: a base moved after the check is not overwritten — update-ref with the old value refuses", async () => {
    const root = await repo();
    git(root, "switch", "-q", "-c", "other");
    const { task, path } = await codeTask(root);
    const head = git(path, "rev-parse", "HEAD");
    let moved = "";
    // The base moves between the check and update-ref: git itself refuses the move.
    const racing = async (dirArg: string, args: string[]): Promise<string> => {
      if (args[0] === "update-ref" && args.includes("refs/heads/main") && !moved) {
        moved = git(root, "commit-tree", git(root, "rev-parse", "main^{tree}"), "-p", "main", "-m", "raced");
        git(root, "update-ref", "refs/heads/main", moved);
      }
      return execFileSync("git", ["-C", dirArg, ...args], { encoding: "utf8" });
    };
    const result = await mergeAndClose({ ...deps(), git: racing }, task.id, "CLI");
    expect(result.kind).toBe("refused");
    expect(git(root, "rev-parse", "main")).toBe(moved);
    expect(isAncestor(root, head, "main")).toBe(false);
    expect(store.tasks.getTask(task.id)!.status).toBe("in_review");
    expect(comments(task.id)[0]).toContain(BASE_MOVED);
  });

  it("the branch is in the base already: only Done and the archive, no tests", async () => {
    const root = await repo();
    const { task, branch, workspaceId } = await codeTask(root, { status: "done" });
    git(root, "merge", "-q", "--no-ff", "-m", "by hand", branch);
    const result = await mergeAndClose(deps(), task.id, "CLI");
    expect(result).toMatchObject({ kind: "merged", already: true });
    expect(testCalls).toEqual([]);
    expect(fake.archivedWorkspaces).toEqual([workspaceId]);
    expect(comments(task.id)[0]).toContain(`ветка ${branch} уже была в main`);
  });

  it("refuses without changing anything: no label, uncommitted work, an agent at work, an open relay run, an unknown base, a dirty base folder, no worktree", async () => {
    const root = await repo();
    const reason = async (taskId: string) => {
      const p = await prepareMerge(deps(), taskId);
      return p.ok ? "ok" : p.reason;
    };
    const plain = await codeTask(root, { label: null });
    const p = await prepareMerge(deps(), plain.task.id);
    expect(p).toMatchObject({ ok: false, visible: false });

    const dirty = await codeTask(root);
    await writeFile(join(dirty.path, "new.txt"), "x\n");
    expect(await reason(dirty.task.id)).toMatch(/незакоммиченное или неотслеженное: 1/);

    const busy = await codeTask(root);
    fake.agents.get(busy.agentId)!.status = "running";
    expect(await reason(busy.task.id)).toMatch(/работает агент/);

    const reviewed = await codeTask(root);
    state.insertRun({ chainId: "factory", role: "reviewer", taskId: reviewed.task.id, agentId: "rev" });
    expect(await reason(reviewed.task.id)).toMatch(/открыт запуск по задаче \(reviewer\)/);

    const nobase = await codeTask(root, { description: "Без базы" });
    expect(await reason(nobase.task.id)).toMatch(/базовая ветка неизвестна/);
    // …a base for the repository in relay.json is enough.
    await relayJson({ repos: { [root]: { base: "main", tests: "true" } } });
    expect(await reason(nobase.task.id)).toBe("ok");

    await writeFile(join(root, "a.txt"), "edited\n");
    expect(await reason(nobase.task.id)).toMatch(/открыта в .*, и там незакоммиченное/);
    git(root, "checkout", "--", "a.txt");

    const gone = await codeTask(root);
    fake.workspaces.get(gone.workspaceId)!.kind = "directory";
    expect(await reason(gone.task.id)).toMatch(/нет своего worktree/);

    for (const t of [plain, dirty, busy, reviewed, nobase, gone]) expect(store.tasks.getTask(t.task.id)!.status).toBe("in_review");
    expect(comments(dirty.task.id)).toEqual([]);
  });

  it("the runner: one merge of a task at a time, the step while it runs, the CLI `relay merge` with --check", async () => {
    const root = await repo();
    const { task } = await codeTask(root);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The runner is at its tests when it calls them: wait for that call, not for a time (PLG-219: 50 ms was not
    // enough under load, the check still saw «в очереди»).
    let entered!: () => void;
    const inTests = new Promise<void>((r) => (entered = r));
    const slow: RunTests = async (command, cwd, ms) => {
      entered();
      await gate;
      return fakeTests(command, cwd, ms);
    };
    const runner = createMergeRunner({ store, domain, getPaseo: () => fake.paseo as never, runTests: slow });
    registerMergeRunner(runner);
    const check = await runTasksCli(["relay", "merge", "--task", task.key, "--check"], store, domain);
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toMatch(new RegExp(`^${task.key}: можно — ветка plg-\\d+ → main, тесты: npm test$`));
    const started = runner.start(task.id, "кнопка");
    expect(started.started).toBe(true);
    expect(runner.start(task.id, "кнопка")).toEqual({ started: false, error: "слияние этой задачи уже идёт" });
    await inTests;
    expect(await runner.check(task.id)).toMatchObject({ state: "running", step: "тесты" });
    release();
    const result = started.started ? await started.done : null;
    expect(result?.kind).toBe("merged");
    expect((await runner.check(task.id)).last).toMatch(/влита в main/);
    const again = await runTasksCli(["relay", "merge", "--task", task.key], store, domain);
    expect(again.exitCode).toBe(1);
    expect(again.stdout).toMatch(/не влито, ничего не менялось — у задачи нет своего worktree/);
  });

  it("the CLI waits for the result and says it in one line", async () => {
    const root = await repo();
    await relayJson({ repos: { [root]: { tests: "true" } } });
    const { task, branch } = await codeTask(root);
    registerMergeRunner(createMergeRunner({ store, domain, getPaseo: () => fake.paseo as never, runTests: fakeTests }));
    const out = await runTasksCli(["relay", "merge", "--task", task.key], store, domain);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toMatch(new RegExp(`^${task.key}: ветка ${branch} влита в main, [0-9a-f]{9}; Done; рабочих мест в архив: 1$`));
  });

  it("a workspace another open task works in stays; the task is Done and the reason is in the comment", async () => {
    const root = await repo();
    const { task, workspaceId } = await codeTask(root);
    const other = domain.createTask({ projectId: projectId(), title: "Соседняя", status: "todo" });
    if (!other.ok) throw new Error("task");
    store.tasks.upsertTaskThread({ taskId: other.task.id, threadId: "agent-other", workspaceId, presetName: "Dev", title: "t", liveStatus: "completed" });
    const result = await mergeAndClose(deps(), task.id, "CLI");
    expect(result.kind).toBe("merged");
    expect(fake.archivedWorkspaces).toEqual([]);
    expect(store.tasks.getTask(task.id)!.status).toBe("done");
    expect(comments(task.id)[0]).toContain(`оставлено — рабочее место нужно задаче ${other.task.key} (todo)`);
  });

  it("the card's line says what the button will do", () => {
    const base = { visible: true, reason: null, branch: "plg-7", base: "main", tests: "npm test", merged: false, step: null, last: null };
    expect(mergeCloseLine({ ...base, state: "ready" })).toMatch(/^Ветка plg-7 → main \(локально, без push\), затем тесты: npm test/);
    expect(mergeCloseLine({ ...base, state: "ready", merged: true })).toMatch(/уже в main/);
    expect(mergeCloseLine({ ...base, state: "unavailable", reason: "нет worktree" })).toBe("Нельзя: нет worktree");
    expect(mergeCloseLine({ ...base, state: "running", step: "тесты" })).toMatch(/^Идёт: тесты/);
  });

  it("the shell runner: exit code, output and the time limit", async () => {
    const cwd = await mkdtemp(join(dir, "sh-"));
    expect(await runShellTests("echo hello; exit 0", cwd, 10_000)).toMatchObject({ code: 0, output: "hello\n", timedOut: false });
    expect(await runShellTests("echo bad >&2; exit 3", cwd, 10_000)).toMatchObject({ code: 3, output: "bad\n" });
    const slow = await runShellTests("sleep 5", cwd, 200);
    expect(slow.timedOut).toBe(true);
    expect(existsSync(cwd)).toBe(true);
    expect(await readFile(join(dir, "relay.json"), "utf8")).toContain("merge");
  });
});
