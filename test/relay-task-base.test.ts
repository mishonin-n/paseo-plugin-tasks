// PLG-89: real task store + delegate + relay actions; the SDK double creates real git worktrees.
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
import { decide } from "../server/relay/decide";
import { resolveTaskBase, taskBaseBranch } from "../server/fork/task-base";

const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

describe("task base syntax", () => {
  it("reads only a standalone description line, preserving underscores", () => {
    expect(taskBaseBranch("Контекст: `База: ignored`\nБаза: `integration/android_v2`\r\n## Готово, когда")).toBe("integration/android_v2");
    expect(taskBaseBranch("```md\nБаза: example\n```\nЧто нужно: База: other")).toBeNull();
    expect(taskBaseBranch(null)).toBeNull();
  });
  it.each(["База:", "База: one two", "База: one\nБаза: two", "База: `broken"])("rejects malformed declaration %s", (text) => {
    expect(() => taskBaseBranch(text)).toThrow();
  });
});

describe("relay task base integration", () => {
  let temp: string;
  let root: string;
  let store: ReturnType<typeof createApiStore>;
  let domain: ReturnType<typeof createDomainHandlers>;
  let state: ReturnType<typeof createRelayState>;
  let ctx: ActContext;
  let projectId: string;
  let baseHead: string;
  let sources: { kind: string; baseBranch?: string }[];
  let starts: { prompt: string; workspaceId: string }[];
  let number: number;
  let beforeWorktree: () => void;
  const workspaces = new Map<string, { dir: string; kind: string }>();

  beforeEach(async () => {
    temp = mkdtempSync(join(tmpdir(), "relay-task-base-"));
    root = join(temp, "repo"); mkdirSync(root);
    git(root, "init", "-b", "master");
    git(root, "config", "user.name", "Test"); git(root, "config", "user.email", "test@example.com");
    writeFileSync(join(root, "common"), "master\n"); git(root, "add", "."); git(root, "commit", "-m", "master");
    git(root, "checkout", "-b", "integration/android");
    writeFileSync(join(root, "migration"), "base only\n"); git(root, "add", "."); git(root, "commit", "-m", "integration migration");
    baseHead = git(root, "rev-parse", "HEAD"); git(root, "tag", "tag-only"); git(root, "checkout", "master");
    store = createApiStore(openTasksDatabase(join(temp, "tasks.db")), temp);
    domain = createDomainHandlers(store, () => null); state = createRelayState(store.db);
    projectId = domain.createProject({ name: "Test", prefix: "TST", color: "blue", linkedBbProjectId: "prj_test" }).project.id;
    domain.createPreset({ name: "Dev", providerId: "codex", modelId: "gpt-6", reasoningLevel: "high", permissionMode: "auto", environmentKind: "new-worktree", baseBranch: "master" });
    domain.createPreset({ name: "Review", providerId: "claude", modelId: "test", reasoningLevel: "high", permissionMode: "auto", environmentKind: "project-default" });
    sources = []; starts = []; number = 0; beforeWorktree = () => {}; workspaces.clear();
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
      workspaces: { ref: handle, create: async (options: { source: { kind: string; path?: string; baseBranch?: string; worktreeSlug?: string } }) => {
        const source = options.source; sources.push(source);
        const id = `ws-${++number}`;
        const dir = source.kind === "worktree" ? join(temp, id) : source.path!;
        if (source.kind === "worktree") beforeWorktree();
        if (source.kind === "worktree") git(root, "worktree", "add", "-b", source.worktreeSlug!, dir, source.baseBranch ?? "HEAD");
        workspaces.set(id, { dir, kind: source.kind }); return handle(id);
      } },
      providers: {},
    };
    const parsed = parseRelayConfig(JSON.stringify({ version: 1, chains: [{ id: "test", mode: "live", projects: ["TST"], homeTask: "TST-999", handoff: { preset: "Dev" }, executors: { TST: { preset: "Dev", reviewPresets: ["Review"] } } }] }));
    if (parsed.status !== "ok") throw new Error(JSON.stringify(parsed));
    const config = parsed.config; const chain = config.chains[0]!; const now = Date.now();
    const snapshot = await buildSnapshot({ store, state, config, chain, now, live: new Map(), gitHead: async () => null, accountRoom: async () => null });
    ctx = { store, domain, state, config, chain, now, snapshot, paseo: paseo as never, log: (...a: unknown[]) => { if (process.env.DBG) console.log(...a); } };
  });
  afterEach(() => { store?.db.close(); rmSync(temp, { recursive: true, force: true }); });
  function task(description = "") {
    const result = domain.createTask({ projectId, title: "Test task", description, status: "todo" });
    if (!result.ok) throw new Error("task failed");
    return result.task;
  }
  const labelsOf = (id: string) => {
    const names = new Map(domain.listLabels({ projectId }).labels.map((l) => [l.id, l.name]));
    return store.tasks.listTaskLabels(id).map((l) => names.get(l.labelId));
  };
  const launch = (id: string) => act([{ kind: "launchExecutor", taskId: id, presetName: "Dev", attempt: 1, reason: "queue", urgent: false }], ctx);

  it("starts from integration/android, reuses task branch, and reviews only its diff", async () => {
    const t = task("База: integration/android"); await launch(t.id);
    expect(starts).toHaveLength(1); expect(sources[0]?.baseBranch).toBe("refs/heads/integration/android");
    const workspaceId = starts[0]!.workspaceId; const dir = workspaces.get(workspaceId)!.dir;
    expect(git(dir, "rev-parse", "HEAD")).toBe(baseHead);
    writeFileSync(join(dir, "feature"), "task change\n"); git(dir, "add", "."); git(dir, "commit", "-m", "task change");
    const taskHead = git(dir, "rev-parse", "HEAD");
    await launch(t.id); expect(sources).toHaveLength(1); expect(starts[1]!.workspaceId).toBe(workspaceId);
    expect(git(dir, "rev-parse", "HEAD")).toBe(taskHead);
    const report = store.tasks.createComment({ taskId: t.id, kind: "agent", authorName: "dev", presetName: "Dev", threadId: null, body: `Репозиторий ${root}, коммит ${taskHead}` });
    await act([{ kind: "launchReviewer", taskId: t.id, presetName: "Review", attempt: 1, round: 1, executorWorkspaceId: workspaceId, reportCommentId: report.id }], ctx);
    const review = starts.at(-1)!;
    expect(review.prompt).toContain("Базовая ветка задачи: integration/android");
    expect(review.prompt).toContain(`git diff ${baseHead}...HEAD`);
    expect(starts[0]!.prompt).toContain("эстафета взяла её как refs/heads/integration/android");
    const copy = workspaces.get(review.workspaceId)!.dir;
    expect(git(copy, "diff", "--name-only", "refs/heads/integration/android...HEAD")).toBe("feature");
    expect(git(copy, "diff", "--name-only", "master...HEAD")).toBe("feature\nmigration");
  });
  it("keeps preset master without a declaration", async () => {
    const t = task(); await launch(t.id); expect(sources[0]?.baseBranch).toBe("master");
    const workspaceId = starts[0]!.workspaceId;
    expect(git(workspaces.get(workspaceId)!.dir, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "master"));
    await act([{ kind: "launchReviewer", taskId: t.id, presetName: "Review", attempt: 1, round: 1, executorWorkspaceId: workspaceId, reportCommentId: null }], ctx);
    expect(starts.at(-1)!.prompt).toContain("Базовая ветка задачи: master");
  });
  // PLG-89 review round 2: the executor branches from origin when the local base only lags it;
  // the reviewer must diff from that same ref, or the base's own commits show up as the task's.
  it("reviews from the executor's ref when the local base lags origin", async () => {
    git(root, "checkout", "integration/android");
    writeFileSync(join(root, "upstream"), "pushed\n"); git(root, "add", "."); git(root, "commit", "-m", "upstream migration");
    const upstream = git(root, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/remotes/origin/integration/android", upstream); git(root, "reset", "--hard", baseHead); git(root, "checkout", "master");
    const t = task("База: integration/android"); await launch(t.id);
    expect(sources[0]?.baseBranch).toBe("refs/remotes/origin/integration/android");
    expect(starts[0]!.prompt).toContain("эстафета взяла её как refs/remotes/origin/integration/android");
    const workspaceId = starts[0]!.workspaceId; const dir = workspaces.get(workspaceId)!.dir;
    expect(git(dir, "rev-parse", "HEAD")).toBe(upstream);
    writeFileSync(join(dir, "feature"), "task change\n"); git(dir, "add", "."); git(dir, "commit", "-m", "task feature");
    const taskHead = git(dir, "rev-parse", "HEAD");
    const report = store.tasks.createComment({ taskId: t.id, kind: "agent", authorName: "dev", presetName: "Dev", threadId: null, body: `Репозиторий ${root}, коммит ${taskHead}` });
    await act([{ kind: "launchReviewer", taskId: t.id, presetName: "Review", attempt: 1, round: 1, executorWorkspaceId: workspaceId, reportCommentId: report.id }], ctx);
    const review = starts.at(-1)!;
    // Run exactly the commands the reviewer is told to run, in its copy.
    const diffRef = review.prompt.match(/git diff (\S+)\.\.\.HEAD/)?.[1];
    const logRef = review.prompt.match(/git log (\S+)\.\.HEAD/)?.[1];
    expect(diffRef).toBe(upstream); expect(logRef).toBe(diffRef);
    expect(review.prompt).not.toContain("refs/heads/integration/android");
    const copy = workspaces.get(review.workspaceId)!.dir;
    expect(git(copy, "rev-parse", "HEAD")).toBe(taskHead);
    expect(git(copy, "diff", "--name-only", `${diffRef}...HEAD`)).toBe("feature");
    expect(git(copy, "log", "--format=%s", `${logRef}..HEAD`)).toBe("task feature");
    // The old rule (local head first) is what put the base's migration into the diff.
    expect(git(copy, "diff", "--name-only", "refs/heads/integration/android...HEAD")).toBe("feature\nupstream");
  });
  // Commits `file` on top of `from` and returns the new commit, leaving master checked out.
  function commitOn(from: string, file: string): string {
    git(root, "checkout", "--detach", from);
    writeFileSync(join(root, file), "x\n"); git(root, "add", "."); git(root, "commit", "-m", file);
    const sha = git(root, "rev-parse", "HEAD"); git(root, "checkout", "master");
    return sha;
  }
  const commitIn = (dir: string, file: string) => { writeFileSync(join(dir, file), "x\n"); git(dir, "add", "."); git(dir, "commit", "-m", file); };
  async function review(taskId: string, workspaceId: string) {
    const head = git(workspaces.get(workspaceId)!.dir, "rev-parse", "HEAD");
    const report = store.tasks.createComment({ taskId, kind: "agent", authorName: "dev", presetName: "Dev", threadId: null, body: `Репозиторий ${root}, коммит ${head}` });
    await act([{ kind: "launchReviewer", taskId, presetName: "Review", attempt: 1, round: 1, executorWorkspaceId: workspaceId, reportCommentId: report.id }], ctx);
    const { prompt, workspaceId: at } = starts.at(-1)!;
    const copy = workspaces.get(at)!.dir;
    const from = prompt.match(/git diff (\S+)\.\.\.HEAD/)![1]!;
    expect(prompt).toContain(`git log ${from}..HEAD`);
    return { prompt, from, files: git(copy, "diff", "--name-only", `${from}...HEAD`), log: git(copy, "log", "--format=%s", `${from}..HEAD`) };
  }
  const local = "refs/heads/integration/android"; const origin = "refs/remotes/origin/integration/android";
  // PLG-89 review round 3: started from origin/B, then the local base moved A→C without B.
  it("reviews from the recorded start when the local base diverges during the work", async () => {
    const upstream = commitOn(baseHead, "upstream"); git(root, "update-ref", origin, upstream);
    const t = task("База: integration/android"); await launch(t.id);
    const { workspaceId } = starts[0]!; const dir = workspaces.get(workspaceId)!.dir;
    expect(state.listRunsForTask(t.id)[0]).toMatchObject({ baseBranch: "integration/android", baseCommit: upstream });
    commitIn(dir, "feature");
    git(root, "update-ref", local, commitOn(baseHead, "local-only"));
    expect(await resolveTaskBase(root, "integration/android")).toBe(local); // the ref picked now is another one
    expect(await review(t.id, workspaceId)).toMatchObject({ from: upstream, files: "feature", log: "feature" });
    // A rework in the same worktree keeps the start (the reviewer's copy is removed after its verdict).
    workspaces.delete(starts.at(-1)!.workspaceId);
    await launch(t.id); expect(starts.at(-1)!.workspaceId).toBe(workspaceId);
    commitIn(dir, "rework");
    expect(state.listRunsForTask(t.id).filter((r) => r.role === "executor").map((r) => r.baseCommit)).toEqual([upstream, upstream]);
    expect(await review(t.id, workspaceId)).toMatchObject({ from: upstream, files: "feature\nrework" });
  });
  it("records where the worktree really started when Paseo fetches a newer origin base", async () => {
    git(root, "update-ref", origin, commitOn(baseHead, "upstream"));
    const newer = commitOn(origin, "fetched"); beforeWorktree = () => git(root, "update-ref", origin, newer);
    const t = task("База: integration/android"); await launch(t.id);
    expect(state.listRunsForTask(t.id)[0]!.baseCommit).toBe(newer);
  });
  it("moves the point forward when the executor merged a newer base", async () => {
    const t = task("База: integration/android"); await launch(t.id);
    const { workspaceId } = starts[0]!; const dir = workspaces.get(workspaceId)!.dir;
    commitIn(dir, "feature");
    const newer = commitOn(baseHead, "newer-base"); git(root, "update-ref", local, newer);
    git(dir, "merge", "--no-edit", newer);
    const result = await review(t.id, workspaceId);
    expect(result).toMatchObject({ from: newer, files: "feature" });
    expect(result.prompt).toContain(`ветка исполнителя начата от ${baseHead}`);
  });
  it("still shows the work after it was merged into the base", async () => {
    const t = task("База: integration/android"); await launch(t.id);
    const { workspaceId } = starts[0]!; const dir = workspaces.get(workspaceId)!.dir;
    commitIn(dir, "feature"); git(root, "update-ref", local, git(dir, "rev-parse", "HEAD"));
    expect(await review(t.id, workspaceId)).toMatchObject({ from: baseHead, files: "feature" });
  });
  it("uses the recorded start when the base branch is gone by review time", async () => {
    const t = task("База: integration/android"); await launch(t.id);
    const { workspaceId } = starts[0]!; commitIn(workspaces.get(workspaceId)!.dir, "feature");
    git(root, "branch", "-D", "integration/android");
    expect(await review(t.id, workspaceId)).toMatchObject({ from: baseHead, files: "feature" });
  });
  it("falls back to the current ref for a run without a recorded start", async () => {
    const t = task("База: integration/android"); await launch(t.id);
    store.db.exec("UPDATE relay_runs SET base_branch = NULL, base_commit = NULL");
    const { workspaceId } = starts[0]!; commitIn(workspaces.get(workspaceId)!.dir, "feature");
    expect(await review(t.id, workspaceId)).toMatchObject({ from: local, files: "feature" });
  });
  it("tells the reviewer when neither a recorded start nor the task base is there", async () => {
    const t = task("База: integration/android"); await launch(t.id);
    store.db.exec("UPDATE relay_runs SET base_branch = NULL, base_commit = NULL");
    const workspaceId = starts[0]!.workspaceId;
    git(root, "branch", "-D", "integration/android");
    await act([{ kind: "launchReviewer", taskId: t.id, presetName: "Review", attempt: 1, round: 1, executorWorkspaceId: workspaceId, reportCommentId: null }], ctx);
    const prompt = starts.at(-1)!.prompt;
    expect(prompt).toContain("Базовая ветка задачи: integration/android — эстафета её не нашла");
    expect(prompt).toContain("не подменяй её другой веткой");
    expect(prompt).not.toMatch(/git diff \S+\.\.\.HEAD/);
  });
  it("fetches an origin-only branch and uses the remote ref", async () => {
    const remote = join(temp, "origin.git"); git(root, "clone", "--bare", root, remote);
    git(root, "remote", "add", "origin", remote); git(root, "branch", "-D", "integration/android");
    await launch(task("База: integration/android").id);
    expect(sources[0]?.baseBranch).toBe("refs/remotes/origin/integration/android");
    expect(git(workspaces.get(starts[0]!.workspaceId)!.dir, "rev-parse", "HEAD")).toBe(baseHead);
  });
  it("uses a cached origin ref when local branch is absent", async () => {
    git(root, "update-ref", "refs/remotes/origin/integration/android", baseHead); git(root, "branch", "-D", "integration/android");
    expect(await resolveTaskBase(root, "integration/android")).toBe("refs/remotes/origin/integration/android");
  });
  it("prefers the cached origin ref when the local branch only lags it, else the local head", async () => {
    git(root, "checkout", "integration/android");
    writeFileSync(join(root, "remote-only"), "x\n"); git(root, "add", "."); git(root, "commit", "-m", "pushed by someone");
    git(root, "update-ref", "refs/remotes/origin/integration/android", "HEAD"); git(root, "reset", "--hard", baseHead); git(root, "checkout", "master");
    expect(await resolveTaskBase(root, "integration/android")).toBe("refs/remotes/origin/integration/android");
    git(root, "update-ref", "refs/remotes/origin/integration/android", baseHead);
    expect(await resolveTaskBase(root, "integration/android")).toBe("refs/heads/integration/android");
    git(root, "checkout", "integration/android");
    writeFileSync(join(root, "local-only"), "x\n"); git(root, "add", "."); git(root, "commit", "-m", "merged locally"); git(root, "checkout", "master");
    expect(await resolveTaskBase(root, "integration/android")).toBe("refs/heads/integration/android");
  });
  it.each(["База: missing", "База:", "База: integration/android\nБаза: master", "База: master~1", "База: --help", "База: HEAD", "База: tag-only"])("blocks before any agent/workspace/run for %s and records comment and event", async (description) => {
    const t = task(description); await launch(t.id);
    expect(starts).toHaveLength(0); expect(sources).toHaveLength(0); expect(state.listRunsForTask(t.id)).toHaveLength(0);
    expect(store.tasks.getTask(t.id)?.status).toBe("on_hold");
    // PLG-102: not a bare On Hold — a «Вопрос:» to the product of the project and the question label.
    expect(store.tasks.listComments(t.id).some((c) => /^Вопрос: продакту TST — исполнитель TST-\d+ не запущен/.test(c.body))).toBe(true);
    expect(labelsOf(t.id)).toContain("question");
    expect(state.listEvents({ type: "error" }).some((e) => e.taskId === t.id && e.text.includes("исполнитель не запущен"))).toBe(true);
  });
  // PLG-102: the refusal wakes somebody — the next pass launches the product of the project with that question.
  it("a launch refused over a missing base wakes the product of the project on the next pass", async () => {
    const home = domain.createTask({ projectId, title: "Home", description: "", status: "in_progress" });
    if (!home.ok) throw new Error("home failed");
    const t = task("База: missing"); await launch(t.id);
    const parsed = parseRelayConfig(JSON.stringify({ version: 1, chains: [{ id: "test", mode: "live", projects: ["TST"], homeTask: home.task.key, handoff: { preset: "Dev" }, product: { preset: "Review" }, executors: { TST: { preset: "Dev", reviewPresets: ["Review"] } } }] }));
    if (parsed.status !== "ok") throw new Error(JSON.stringify(parsed));
    const config = parsed.config; const chain = config.chains[0]!;
    const snapshot = await buildSnapshot({ store, state, config, chain, now: Date.now() + 60_000, live: new Map(), gitHead: async () => null, accountRoom: async () => null });
    const actions = decide(snapshot);
    const product = actions.filter((a) => a.kind === "launchProduct");
    expect(product).toEqual([expect.objectContaining({ prefix: "TST", taskIds: [t.id] })]);
    expect(actions.filter((a) => a.kind === "launchExecutor")).toHaveLength(0);
    // The product is told the relay's question.
    await act(product, { ...ctx, config, chain, snapshot });
    expect(starts).toHaveLength(1);
    expect(starts[0]!.prompt).toContain("Ты — продакт TST");
    expect(starts[0]!.prompt).toMatch(/Вопрос: продакту TST — исполнитель TST-\d+ не запущен: Базовая ветка «missing» не найдена/);
    expect(store.tasks.getTask(t.id)?.status).toBe("on_hold");
  });
  it("does not change local environment presets without a declaration", async () => {
    const preset = store.tasks.listPresets().find((p) => p.name === "Dev")!;
    domain.updatePreset({ presetId: preset.id, environmentKind: "project-default" });
    await launch(task().id); expect(sources[0]?.kind).toBe("directory");
  });
  // PLG-102: a preset without worktrees works in the shared folder; the base goes to the executor and reviewer.
  it("starts a shared-folder executor with an explicit base and the reviewer diffs from it", async () => {
    const preset = store.tasks.listPresets().find((p) => p.name === "Dev")!;
    domain.updatePreset({ presetId: preset.id, environmentKind: "project-default" });
    const t = task("База: integration/android"); await launch(t.id);
    expect(starts).toHaveLength(1); expect(sources[0]?.kind).toBe("directory"); expect(sources.some((x) => x.kind === "worktree")).toBe(false);
    expect(store.tasks.getTask(t.id)?.status).toBe("in_progress"); expect(labelsOf(t.id)).not.toContain("question");
    const prompt = starts[0]!.prompt;
    expect(prompt).toContain("Базовая ветка задачи: integration/android (эстафета взяла её как refs/heads/integration/android)");
    expect(prompt).toContain("ты в общей папке проекта");
    expect(prompt).toContain("git switch -c <ветка задачи> refs/heads/integration/android");
    expect(state.listRunsForTask(t.id)[0]).toMatchObject({ baseBranch: "integration/android", baseCommit: baseHead });
    // The executor branches off the base in the shared folder, as told; the base moves on meanwhile.
    const workspaceId = starts[0]!.workspaceId;
    git(root, "switch", "-c", "tst-1", "refs/heads/integration/android"); commitIn(root, "feature");
    git(root, "update-ref", local, commitOn(baseHead, "base-moved-on")); git(root, "switch", "tst-1");
    const result = await review(t.id, workspaceId);
    expect(result).toMatchObject({ from: baseHead, files: "feature", log: "feature" });
    expect(result.prompt).toContain("Базовая ветка задачи: integration/android");
    expect(result.prompt).toContain("это коммит базы на старте исполнителя");
  });
  it("preserves dry-run without git or workspace side effects", async () => {
    ctx.snapshot.dryRun = true; const t = task("База: missing"); await launch(t.id);
    expect(sources).toHaveLength(0); expect(store.tasks.getTask(t.id)?.status).toBe("todo");
  });
});
