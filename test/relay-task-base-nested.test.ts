// PLG-180: a «База:» branch that only a repository nested in the project has (the Tasks fork in the
// factory, plugins/paseo-plugin-tasks) starts the executor; the worktree is cut in that repository and
// the reviewer diffs there. Real task store + delegate + relay actions; the SDK double makes real git worktrees.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiStore, createDomainHandlers } from "../server/domain";
import { openTasksDatabase } from "../server/sqlite";
import { act, type ActContext } from "../server/relay/act";
import { parseRelayConfig } from "../server/relay/config";
import { createRelayState } from "../server/relay/state";
import { buildSnapshot } from "../server/relay/snapshot";
import { findTaskBase, mergeRepoPaths } from "../server/fork/task-base";

const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function repo(dir: string, branch: string | null): string | null {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test"); git(dir, "config", "user.email", "test@example.com");
  writeFileSync(join(dir, "common"), "main\n"); git(dir, "add", "."); git(dir, "commit", "-m", "main");
  if (!branch) return null;
  git(dir, "checkout", "-b", branch);
  writeFileSync(join(dir, "base-only"), "base\n"); git(dir, "add", "."); git(dir, "commit", "-m", "base commit");
  const head = git(dir, "rev-parse", "HEAD"); git(dir, "checkout", "main");
  return head;
}

describe("relay task base in a nested repository (PLG-180)", () => {
  let temp: string;
  let root: string;
  let fork: string;
  let forkBase: string;
  let store: ReturnType<typeof createApiStore>;
  let domain: ReturnType<typeof createDomainHandlers>;
  let state: ReturnType<typeof createRelayState>;
  let ctx: ActContext;
  let projectId: string;
  let sources: { kind: string; cwd?: string; baseBranch?: string }[];
  let starts: { prompt: string; workspaceId: string }[];
  let number: number;
  const workspaces = new Map<string, { dir: string; kind: string }>();

  async function setup(merge?: unknown) {
    const parsed = parseRelayConfig(JSON.stringify({ version: 1, chains: [{ id: "test", mode: "live", projects: ["TST"], homeTask: "TST-999", handoff: { preset: "Dev" }, executors: { TST: { preset: "Dev", reviewPresets: ["Review"] } } }], ...(merge ? { merge } : {}) }));
    if (parsed.status !== "ok") throw new Error(JSON.stringify(parsed));
    const config = parsed.config; const chain = config.chains[0]!; const now = Date.now();
    const snapshot = await buildSnapshot({ store, state, config, chain, now, live: new Map(), gitHead: async () => null, accountRoom: async () => null });
    const handle = (id: string) => ({
      id,
      refresh: async () => { const w = workspaces.get(id)!; return { workspaceDirectory: w.dir, projectRootPath: root, workspaceKind: w.kind, status: "active" }; },
      agents: { create: async (options: { prompt: string }) => {
        starts.push({ prompt: options.prompt, workspaceId: id });
        return { id: `agent-${++number}`, timeline: { append: async () => ({}) } };
      } },
    });
    const paseo = {
      projects: { list: async () => ({ projects: [{ projectId: "prj_test", projectDisplayName: "Test", projectRootPath: root, projectKind: "git" }] }) },
      workspaces: { ref: handle, create: async (options: { source: { kind: string; path?: string; cwd?: string; baseBranch?: string; worktreeSlug?: string } }) => {
        const source = options.source; sources.push(source);
        const id = `ws-${++number}`;
        const dir = source.kind === "worktree" ? join(temp, id) : source.path!;
        // Paseo cuts the worktree from the repository at `cwd`.
        if (source.kind === "worktree") git(source.cwd ?? root, "worktree", "add", "-b", source.worktreeSlug!, dir, source.baseBranch ?? "HEAD");
        workspaces.set(id, { dir, kind: source.kind }); return handle(id);
      } },
      providers: {},
    };
    ctx = { store, domain, state, config, chain, now, snapshot, paseo: paseo as never, log: () => {} };
  }

  beforeEach(async () => {
    temp = mkdtempSync(join(tmpdir(), "relay-task-base-nested-"));
    root = join(temp, "factory");
    repo(root, null);
    fork = join(root, "plugins", "paseo-plugin-tasks");
    forkBase = repo(fork, "feat/quota-fallback")!;
    store = createApiStore(openTasksDatabase(join(temp, "tasks.db")), temp);
    domain = createDomainHandlers(store, () => null); state = createRelayState(store.db);
    projectId = domain.createProject({ name: "Test", prefix: "TST", color: "blue", linkedBbProjectId: "prj_test" }).project.id;
    // The factory's executor works in the shared folder (Фабрика · Разработчик, project-default).
    domain.createPreset({ name: "Dev", providerId: "claude", modelId: "test", reasoningLevel: "high", permissionMode: "auto", environmentKind: "project-default" });
    domain.createPreset({ name: "Review", providerId: "codex", modelId: "test", reasoningLevel: "high", permissionMode: "auto", environmentKind: "project-default" });
    sources = []; starts = []; number = 0; workspaces.clear();
    await setup();
  });
  afterEach(() => { store?.db.close(); rmSync(temp, { recursive: true, force: true }); });

  function task(description: string) {
    const result = domain.createTask({ projectId, title: "Fork task", description, status: "todo" });
    if (!result.ok) throw new Error("task failed");
    return result.task;
  }
  const labelsOf = (id: string) => {
    const names = new Map(domain.listLabels({ projectId }).labels.map((l) => [l.id, l.name]));
    return store.tasks.listTaskLabels(id).map((l) => names.get(l.labelId));
  };
  const launch = (id: string) => act([{ kind: "launchExecutor", taskId: id, presetName: "Dev", attempt: 1, reason: "queue", urgent: false }], ctx);
  const useWorktrees = () => domain.updatePreset({ presetId: store.tasks.listPresets().find((p) => p.name === "Dev")!.id, environmentKind: "new-worktree" });
  const refusal = (id: string) => store.tasks.listComments(id).find((c) => c.body.startsWith("Вопрос: продакту TST"))?.body ?? null;

  it("starts a shared-folder executor on a branch only the nested repository has, and the reviewer diffs there", async () => {
    const t = task("Чинит форк.\nБаза: feat/quota-fallback\n## Готово, когда\n- ok");
    await launch(t.id);
    expect(starts).toHaveLength(1);
    expect(store.tasks.getTask(t.id)?.status).toBe("in_progress");
    expect(labelsOf(t.id)).not.toContain("question");
    expect(refusal(t.id)).toBeNull();
    const prompt = starts[0]!.prompt;
    expect(prompt).toContain("Базовая ветка задачи: feat/quota-fallback (эстафета взяла её как refs/heads/feat/quota-fallback)");
    expect(prompt).toContain(`во вложенном репозитории ${fork}`);
    expect(prompt).toContain(`git -C ${fork} switch -c <ветка задачи> refs/heads/feat/quota-fallback`);
    expect(state.listRunsForTask(t.id)[0]).toMatchObject({ baseBranch: "feat/quota-fallback", baseCommit: forkBase });

    // The executor branches off the base in the fork, as told; the base moves on meanwhile.
    git(fork, "switch", "-c", "plg-1", "refs/heads/feat/quota-fallback");
    writeFileSync(join(fork, "feature"), "x\n"); git(fork, "add", "."); git(fork, "commit", "-m", "feature");
    const head = git(fork, "rev-parse", "HEAD");
    git(fork, "switch", "feat/quota-fallback"); writeFileSync(join(fork, "moved"), "x\n"); git(fork, "add", "."); git(fork, "commit", "-m", "base moved on"); git(fork, "switch", "plg-1");
    const report = store.tasks.createComment({ taskId: t.id, kind: "agent", authorName: "dev", presetName: "Dev", threadId: null, body: `Репозиторий ${fork}, ветка plg-1, коммит ${head}` });
    await act([{ kind: "launchReviewer", taskId: t.id, presetName: "Review", attempt: 1, round: 1, executorWorkspaceId: starts[0]!.workspaceId, reportCommentId: report.id }], ctx);
    const review = starts.at(-1)!.prompt;
    expect(review).toContain(`Точка сравнения — ${forkBase}: это коммит базы на старте исполнителя`);
    expect(review).not.toContain("эстафета её не нашла");
    const copyFork = review.match(/в твоей копии — (\S+)\)/)?.[1];
    expect(copyFork).toBeTruthy();
    expect(review).toContain(`во вложенном репозитории ${fork}`);
    expect(git(copyFork!, "rev-parse", "HEAD")).toBe(head);
    expect(git(copyFork!, "diff", "--name-only", `${forkBase}...HEAD`)).toBe("feature");
    expect(git(copyFork!, "log", "--format=%s", `${forkBase}..HEAD`)).toBe("feature");
  });

  it("cuts the task worktree in the nested repository", async () => {
    useWorktrees();
    const t = task("База: feat/quota-fallback");
    await launch(t.id);
    expect(sources).toEqual([expect.objectContaining({ kind: "worktree", cwd: fork, baseBranch: "refs/heads/feat/quota-fallback" })]);
    const dir = workspaces.get(starts[0]!.workspaceId)!.dir;
    expect(git(dir, "rev-parse", "HEAD")).toBe(forkBase);
    expect(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(join(fork, ".git"));
    expect(starts[0]!.prompt).toContain(`worktree задачи эстафета создала в нём`);
    expect(state.listRunsForTask(t.id)[0]).toMatchObject({ baseBranch: "feat/quota-fallback", baseCommit: forkBase });
  });

  it("finds a repository listed in merge.repos deeper than the folder scan", async () => {
    const deep = join(root, "a", "b", "c", "fork");
    const deepBase = repo(deep, "feat/deep")!;
    expect((await findTaskBase(root, "feat/deep").catch((e: Error) => e)) instanceof Error).toBe(true);
    await setup({ repos: { [deep]: { base: "feat/deep" }, "/elsewhere/repo": {} } });
    expect(mergeRepoPaths(ctx.config.merge, root)).toEqual([deep]);
    const t = task("База: feat/deep"); await launch(t.id);
    expect(starts).toHaveLength(1);
    expect(state.listRunsForTask(t.id)[0]).toMatchObject({ baseCommit: deepBase });
  });

  it("keeps the project's own branch first when a nested repository has it too", async () => {
    git(root, "branch", "feat/quota-fallback");
    expect(await findTaskBase(root, "feat/quota-fallback")).toEqual({ repo: root, ref: "refs/heads/feat/quota-fallback", nested: false });
    const t = task("База: feat/quota-fallback"); await launch(t.id);
    expect(starts[0]!.prompt).not.toContain("вложенном репозитории");
    expect(state.listRunsForTask(t.id)[0]).toMatchObject({ baseCommit: git(root, "rev-parse", "main") });
  });

  it("refuses as before when no repository has the branch", async () => {
    const t = task("База: feat/missing"); await launch(t.id);
    expect(starts).toHaveLength(0); expect(sources).toHaveLength(0); expect(state.listRunsForTask(t.id)).toHaveLength(0);
    expect(store.tasks.getTask(t.id)?.status).toBe("on_hold");
    expect(labelsOf(t.id)).toContain("question");
    expect(refusal(t.id)).toMatch(/не запущен: Базовая ветка «feat\/missing» не найдена ни локально, ни в origin — ни в репозитории проекта, ни во вложенных/);
  });

  it("refuses a branch two nested repositories have", async () => {
    repo(join(root, "plugins", "paseo-plugin-mail"), "feat/quota-fallback");
    const t = task("База: feat/quota-fallback"); await launch(t.id);
    expect(starts).toHaveLength(0);
    expect(store.tasks.getTask(t.id)?.status).toBe("on_hold");
    expect(refusal(t.id)).toContain("есть в нескольких вложенных репозиториях проекта");
  });

  it("does not take a worktree inside the project for a repository", async () => {
    git(fork, "worktree", "add", "-b", "feat/only-in-worktree", join(root, "plugins", "paseo-plugin-tasks-plg1"));
    git(fork, "branch", "-m", "feat/only-in-worktree", "feat/wt");
    // The branch is in the fork's refs (the worktree shares them): found once, in the fork itself.
    expect(await findTaskBase(root, "feat/wt")).toMatchObject({ repo: fork, nested: true });
  });
});
