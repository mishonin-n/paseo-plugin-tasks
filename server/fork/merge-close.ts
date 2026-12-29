// Fork (FORK.md): «влить и закрыть» (PLG-161, design §17.2, бывш. PLG-17). A task with the label `code`
// (relay.json `merge.label`) and a worktree of its own: the button in the card or
// `paseo-tasks relay merge --task KEY` merges its branch locally into the base, never forced, runs the
// project's tests, sets the task Done and archives its workspaces and agents at once — through the
// archive's shared step (`archiveTaskNow`, server/fork/archive.ts), not a copy of it.
//
// The order keeps the base safe: when the base moved since the branch left it, the base is merged into the
// branch first (in the task's worktree); a conflict there is aborted and nothing changes. The tests run on
// that merged state in the task's worktree. Only green tests let the branch into the base: a merge commit
// of the base the tests ran on and the branch, written with `git merge-tree` + `commit-tree`: a fast-forward
// in the base's own worktree when the base is checked out somewhere (it must be clean), else `update-ref
// <new> <old>`. A base that moved during the tests is refused, nothing merged (PLG-178). Red tests take the
// branch back to where it was (`reset --keep`). A conflict or red tests: a comment with the reason, the task
// back to its executor (Todo, `rework`, a relay continuation in the same workspace). Nothing is pushed.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { TasksApiStore, TasksDomain } from "../domain";
import { readRelayConfig, type RelayConfig } from "../relay/config";
import { createRelayState } from "../relay/state";
import { taskBaseBranch } from "./task-base";
import { archiveTaskNow, LOCAL_WORKSPACE_KINDS, listAgents, readWorkspace, runGit, type ArchiveWorkspaceInfo, type Git, type WorkspaceOutcome } from "./archive";
import type { MergeCloseState } from "../../shared/merge-contract";

type PaseoApi = PluginHandlerContext["paseo"];

export const MERGE_AUTHOR = "Влить и закрыть";
const WORKING_STATUSES = new Set(["running", "initializing"]);
const OUTPUT_TAIL_LINES = 30;
const OUTPUT_TAIL_CHARS = 3_000;

const repoSchema = z.object({
  // A shell command run in the task's worktree; exit 0 — green.
  tests: z.string().min(1).optional(),
  // The base when the task names none («База:» line, the relay's record, the executor preset's base).
  base: z.string().min(1).optional(),
});

const mergeSchema = z.object({
  label: z.string().min(1).default("code"),
  testTimeoutMinutes: z.number().min(1).default(30),
  // The merge commit's author when the repository has no user.name of its own.
  author: z.object({ name: z.string().min(1), email: z.string().min(1) }).optional(),
  // Per repository (its main folder, the one with `.git`): the tests and the default base.
  repos: z.record(z.string(), repoSchema).default({}),
});

export type MergeSettings = z.infer<typeof mergeSchema>;

export function mergeSettings(config: Pick<RelayConfig, "merge"> | null): { status: "ok"; settings: MergeSettings } | { status: "invalid"; error: string } {
  const parsed = mergeSchema.safeParse(config?.merge ?? {});
  if (!parsed.success) return { status: "invalid", error: parsed.error.issues.map((i) => `merge.${i.path.join(".")}: ${i.message}`).join("; ") };
  return { status: "ok", settings: parsed.data };
}

function loadSettings(store: TasksApiStore): { config: RelayConfig | null; settings: MergeSettings } | { error: string } {
  const loaded = readRelayConfig(store.dataDir);
  if (loaded.status === "invalid") return { error: `relay.json не читается: ${loaded.error}` };
  const config = loaded.status === "ok" ? loaded.config : null;
  const settings = mergeSettings(config);
  if (settings.status === "invalid") return { error: settings.error };
  return { config, settings: settings.settings };
}

// ── Tests ──────────────────────────────────────────────────────────────

export interface TestRun {
  code: number | null;
  output: string;
  timedOut: boolean;
  ms: number;
}

export type RunTests = (command: string, cwd: string, timeoutMs: number) => Promise<TestRun>;

export const runShellTests: RunTests = (command, cwd, timeoutMs) =>
  new Promise((done) => {
    const started = Date.now();
    let output = "";
    let timedOut = false;
    const child = spawn("/bin/bash", ["-c", command], { cwd, detached: true, env: { ...process.env, CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    const keep = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > 256_000) output = output.slice(-128_000);
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ code: null, output: `${output}\n${error.message}`, timedOut, ms: Date.now() - started });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output, timedOut, ms: Date.now() - started });
    });
  });

function tail(output: string): string {
  // eslint-disable-next-line no-control-regex
  const lines = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split("\n").filter((l) => l.trim());
  const text = lines.slice(-OUTPUT_TAIL_LINES).join("\n");
  return text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text;
}

// ── What would be merged ───────────────────────────────────────────────

export interface MergeDeps {
  store: TasksApiStore;
  domain: TasksDomain;
  paseo: PaseoApi;
  git?: Git;
  runTests?: RunTests;
  log?: (message: string) => void;
}

export interface MergePlan {
  taskId: string;
  key: string;
  workspaceId: string;
  directory: string;
  branch: string;
  base: string;
  baseWhy: string;
  // The repository's main folder: the key of `merge.repos`.
  root: string;
  tests: string;
  testTimeoutMs: number;
  // The worktree the base is checked out in, or null.
  baseWorktree: string | null;
  // The local base is missing: it is made from origin/<base> before the merge.
  baseFromOrigin: boolean;
  // The branch is in the base already: only Done and the archive.
  merged: boolean;
  identity: string[];
}

export type Prepared = { ok: true; plan: MergePlan } | { ok: false; reason: string; visible: boolean };

function labelsOf(store: TasksApiStore, taskId: string): string[] {
  return store.tasks.listLabelsForTask(taskId).map((l) => l.name.toLowerCase());
}

function tableExists(store: TasksApiStore, name: string): boolean {
  return Boolean(store.db.prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

type RunRow = { role: string; agent_id: string | null; workspace_id: string | null; base_branch: string | null; preset_name: string | null; ended_at: string | null };

function runsOf(store: TasksApiStore, taskId: string): RunRow[] {
  if (!tableExists(store, "relay_runs")) return [];
  return store.db.prepare<[string], RunRow>("SELECT role, agent_id, workspace_id, base_branch, preset_name, ended_at FROM relay_runs WHERE task_id = ? ORDER BY started_at").all(taskId);
}

// The task's own worktree workspaces: its executors' (relay runs) and its threads', not the reviewers' copies.
async function taskWorktrees(deps: MergeDeps, taskId: string, runs: readonly RunRow[]): Promise<ArchiveWorkspaceInfo[]> {
  const reviewers = new Set(runs.filter((r) => r.role === "reviewer").map((r) => r.agent_id).filter(Boolean));
  const reviewerWorkspaces = new Set(runs.filter((r) => r.role === "reviewer").map((r) => r.workspace_id).filter(Boolean));
  const ids = new Set<string>();
  for (const run of runs) if (run.role === "executor" && run.workspace_id) ids.add(run.workspace_id);
  for (const thread of deps.store.tasks.listTaskThreads(taskId)) {
    if (thread.workspaceId && !reviewers.has(thread.threadId) && !reviewerWorkspaces.has(thread.workspaceId)) ids.add(thread.workspaceId);
  }
  const out: ArchiveWorkspaceInfo[] = [];
  for (const id of ids) {
    const ws = await readWorkspace(deps.paseo, id);
    if (!ws || ws.archived || !ws.kind || LOCAL_WORKSPACE_KINDS.has(ws.kind)) continue;
    if (!ws.directory || !existsSync(ws.directory)) continue;
    out.push(ws);
  }
  return out;
}

const ok = (git: Git, dir: string, args: string[]) => git(dir, args).then(() => true, () => false);

function shortBase(name: string): string {
  return name.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
}

async function repoRoot(git: Git, dir: string): Promise<string> {
  const common = (await git(dir, ["rev-parse", "--git-common-dir"])).trim();
  const abs = isAbsolute(common) ? common : resolve(dir, common);
  return dirname(abs);
}

function repoEntry(settings: MergeSettings, root: string): z.infer<typeof repoSchema> | null {
  const norm = (p: string) => p.replace(/\/+$/, "");
  const found = Object.entries(settings.repos).find(([path]) => norm(path) === norm(root));
  return found ? found[1] : null;
}

// The worktree that has `branch` checked out, or null.
async function checkedOutAt(git: Git, root: string, branch: string): Promise<string | null> {
  const list = await git(root, ["worktree", "list", "--porcelain"]).catch(() => "");
  let path: string | null = null;
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branch}` && path) return path;
  }
  return null;
}

export async function prepareMerge(deps: MergeDeps, taskId: string): Promise<Prepared> {
  const { store } = deps;
  const git = deps.git ?? runGit;
  const task = store.tasks.getTask(taskId) ?? store.tasks.getTaskByKey(taskId);
  if (!task) return { ok: false, reason: `нет задачи ${taskId}`, visible: false };
  const loaded = loadSettings(store);
  if ("error" in loaded) return { ok: false, reason: loaded.error, visible: true };
  const { settings } = loaded;
  if (!labelsOf(store, task.id).includes(settings.label.toLowerCase())) return { ok: false, reason: `у задачи нет метки ${settings.label}`, visible: false };
  if (task.status === "canceled") return { ok: false, reason: "задача отменена", visible: true };
  const runs = runsOf(store, task.id);
  const open = runs.find((r) => !r.ended_at);
  if (open) return { ok: false, reason: `у эстафеты открыт запуск по задаче (${open.role}) — дождитесь его конца`, visible: true };
  const worktrees = await taskWorktrees(deps, task.id, runs);
  if (worktrees.length === 0) return { ok: false, reason: "у задачи нет своего worktree (рабочее место в общей папке или уже в архиве)", visible: true };
  if (worktrees.length > 1) return { ok: false, reason: `у задачи несколько worktree: ${worktrees.map((w) => `${w.directory} (${w.branch ?? "?"})`).join(", ")} — влейте вручную`, visible: true };
  const ws = worktrees[0]!;
  const dir = ws.directory!;
  const agents = await listAgents(deps.paseo);
  const working = agents.filter((a) => a.workspaceId === ws.id && (WORKING_STATUSES.has(a.status) || a.pending));
  if (working.length > 0) return { ok: false, reason: `в рабочем месте работает агент ${working.map((a) => a.id.slice(0, 8)).join(", ")}`, visible: true };
  let status: string;
  try {
    status = await git(dir, ["status", "--porcelain", "--untracked-files=all"]);
  } catch (error) {
    return { ok: false, reason: `git status не прочитан в ${dir}: ${(error as Error).message.split("\n")[0]}`, visible: true };
  }
  const dirty = status.split("\n").filter((l) => l.trim()).length;
  if (dirty > 0) return { ok: false, reason: `в ${dir} есть незакоммиченное или неотслеженное: ${dirty} файл(ов)`, visible: true };
  const branch = (await git(dir, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "")).trim();
  if (!branch) return { ok: false, reason: `в ${dir} HEAD не на ветке (detached)`, visible: true };
  const root = await repoRoot(git, dir);
  const repo = repoEntry(settings, root);
  // The base: the task's own line, what the relay recorded, the executor preset's, the repository's in relay.json.
  let base: string | null = null;
  let baseWhy = "";
  try {
    base = taskBaseBranch(task.description);
    if (base) baseWhy = "строка «База:» в описании";
  } catch (error) {
    return { ok: false, reason: (error as Error).message, visible: true };
  }
  if (!base) {
    const recorded = runs.filter((r) => r.role === "executor" && r.base_branch).at(-1)?.base_branch;
    if (recorded) (base = recorded), (baseWhy = "база запуска эстафеты");
  }
  if (!base) {
    const presetName = runs.filter((r) => r.role === "executor" && r.preset_name).at(-1)?.preset_name;
    const preset = presetName ? store.tasks.listPresets().find((p) => p.name === presetName) : undefined;
    if (preset?.baseBranch) (base = preset.baseBranch), (baseWhy = `база заготовки «${preset.name}»`);
  }
  if (!base && repo?.base) (base = repo.base), (baseWhy = `relay.json merge.repos[${root}].base`);
  if (!base) return { ok: false, reason: `базовая ветка неизвестна: нужна строка «База: <ветка>» в описании или merge.repos["${root}"].base в relay.json`, visible: true };
  base = shortBase(base);
  if (base === branch) return { ok: false, reason: `ветка задачи ${branch} и есть базовая — сливать нечего`, visible: true };
  const hasLocal = await ok(git, dir, ["rev-parse", "--verify", "-q", `refs/heads/${base}^{commit}`]);
  const hasOrigin = !hasLocal && (await ok(git, dir, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${base}^{commit}`]));
  if (!hasLocal && !hasOrigin) return { ok: false, reason: `базовой ветки ${base} нет ни локально, ни в origin`, visible: true };
  const baseRef = hasLocal ? `refs/heads/${base}` : `refs/remotes/origin/${base}`;
  const merged = await ok(git, dir, ["merge-base", "--is-ancestor", "HEAD", baseRef]);
  // Tests: the repository's command in relay.json, else `npm test` of a package.json with a test script.
  let tests = repo?.tests ?? null;
  if (!tests) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test) tests = "npm test";
    } catch {
      // no package.json
    }
  }
  if (!tests && !merged) return { ok: false, reason: `не знаю, какими тестами проверить ${root}: задайте merge.repos["${root}"].tests в relay.json`, visible: true };
  const baseWorktree = hasLocal ? await checkedOutAt(git, root, base) : null;
  if (baseWorktree && !merged) {
    const baseDirty = (await git(baseWorktree, ["status", "--porcelain", "--untracked-files=no"]).catch(() => "?")).split("\n").filter((l) => l.trim()).length;
    if (baseDirty > 0) return { ok: false, reason: `базовая ветка ${base} открыта в ${baseWorktree}, и там незакоммиченное — влить некуда`, visible: true };
  }
  const identity: string[] = [];
  const hasName = (await git(dir, ["config", "user.name"]).catch(() => "")).trim();
  if (!hasName) {
    if (!settings.author) return { ok: false, reason: `у git нет user.name для коммита слияния: задайте merge.author в relay.json`, visible: true };
    identity.push("-c", `user.name=${settings.author.name}`, "-c", `user.email=${settings.author.email}`);
  }
  return {
    ok: true,
    plan: {
      taskId: task.id,
      key: task.key,
      workspaceId: ws.id,
      directory: dir,
      branch,
      base,
      baseWhy,
      root,
      tests: tests ?? "",
      testTimeoutMs: settings.testTimeoutMinutes * 60_000,
      baseWorktree,
      baseFromOrigin: !hasLocal,
      merged,
      identity,
    },
  };
}

// ── The merge ──────────────────────────────────────────────────────────

export type MergeResult =
  // Nothing changed: the button can not be used now.
  | { kind: "refused"; key: string | null; reason: string; commentId?: string | null }
  // Done: merged (or was), tests green, workspaces archived (some may stay, `workspaces` says why).
  | { kind: "merged"; key: string; base: string; branch: string; commit: string; already: boolean; workspaces: WorkspaceOutcome[]; agents: number; commentId: string | null }
  // Back to the executor: a conflict with the base or red tests.
  | { kind: "failed"; key: string; base: string; branch: string; reason: string; commentId: string | null };

type Step = (step: string) => void;

function comment(store: TasksApiStore, taskId: string, body: string): string | null {
  return store.tasks.createComment({ taskId, kind: "system", authorName: MERGE_AUTHOR, presetName: null, threadId: null, body }).id;
}

function labelIds(store: TasksApiStore, projectId: string, current: readonly string[], add: readonly string[], remove: readonly string[]): string[] {
  const all = store.tasks.listLabels(projectId);
  const ids = new Set(current);
  for (const name of add) {
    const found = all.find((l) => l.name.toLowerCase() === name.toLowerCase());
    ids.add(found ? found.id : store.tasks.createLabel({ projectId, name, color: "gray" }).id);
  }
  for (const name of remove) {
    const found = all.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (found) ids.delete(found.id);
  }
  return [...ids];
}

function reworkLabel(config: RelayConfig | null): string {
  return config?.labels.rework ?? "rework";
}

function wsLine(o: WorkspaceOutcome): string {
  const what = `${o.directory ?? o.workspaceId}${o.branch ? ` (${o.branch})` : ""}`;
  if (o.outcome === "archived") return `- ${what}: в архиве${o.agentIds.length ? `, агентов: ${o.agentIds.length}` : ""}`;
  if (o.outcome === "gone") return `- ${what}: уже в архиве`;
  return `- ${what}: оставлено — ${o.reason}`;
}

async function backToExecutor(deps: MergeDeps, plan: MergePlan, config: RelayConfig | null, by: string, reason: string, detail: string): Promise<MergeResult> {
  const { store, domain } = deps;
  const body = `Влить и закрыть (${by}): не влито — ${reason}. Ветка ${plan.branch} в ${plan.base} не попала, задача обратно исполнителю (Todo).${detail ? `\n\n${detail}` : ""}`;
  const commentId = comment(store, plan.taskId, body);
  const task = store.tasks.getTask(plan.taskId)!;
  const current = store.tasks.listTaskLabels(plan.taskId).map((l) => l.labelId);
  domain.updateTask({ taskId: plan.taskId, status: "todo", labelIds: labelIds(store, task.projectId, current, [reworkLabel(config)], []), authorName: MERGE_AUTHOR });
  // The relay carries the executor on in the same workspace with this comment as the remarks.
  createRelayState(store.db).putResume({ taskId: plan.taskId, reason: "merge", workspaceId: plan.workspaceId, reportCommentId: null, note: commentId });
  deps.log?.(`${plan.key}: не влито — ${reason}`);
  return { kind: "failed", key: plan.key, base: plan.base, branch: plan.branch, reason, commentId };
}

export async function mergeAndClose(deps: MergeDeps, taskId: string, by: string, step: Step = () => {}): Promise<MergeResult> {
  const { store, domain } = deps;
  const git = deps.git ?? runGit;
  const prepared = await prepareMerge(deps, taskId);
  if (!prepared.ok) return { kind: "refused", key: store.tasks.getTask(taskId)?.key ?? store.tasks.getTaskByKey(taskId)?.key ?? null, reason: prepared.reason };
  const plan = prepared.plan;
  const loaded = loadSettings(store);
  const config = "error" in loaded ? null : loaded.config;
  const dir = plan.directory;
  const id = plan.identity;
  let commit: string;
  if (plan.merged) {
    commit = (await git(dir, ["rev-parse", "HEAD"])).trim();
  } else {
    if (plan.baseFromOrigin) await git(plan.root, ["branch", "--no-track", plan.base, `refs/remotes/origin/${plan.base}`]);
    const before = (await git(dir, ["rev-parse", "HEAD"])).trim();
    const baseBefore = (await git(dir, ["rev-parse", `refs/heads/${plan.base}`])).trim();
    // 1. The base moved since the branch left it: the base into the branch first, in the task's worktree.
    let tookBase = false;
    if (!(await ok(git, dir, ["merge-base", "--is-ancestor", baseBefore, "HEAD"]))) {
      step("слияние с базой");
      try {
        await git(dir, [...id, "merge", "--no-ff", "--no-edit", "-m", `Merge branch '${plan.base}' into ${plan.branch} (${plan.key}: влить и закрыть)`, baseBefore]);
        tookBase = true;
      } catch (error) {
        const conflicts = (await git(dir, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "")).split("\n").filter(Boolean);
        await git(dir, ["merge", "--abort"]).catch(() => "");
        const files = conflicts.length ? `Конфликт в файлах:\n${conflicts.slice(0, 30).map((f) => `- \`${f}\``).join("\n")}` : `git: ${(error as Error).message.split("\n").slice(0, 3).join(" ")}`;
        return backToExecutor(deps, plan, config, by, `конфликт ветки ${plan.branch} с ${plan.base}`, `${files}\n\nСлей ${plan.base} в ветку задачи сам (merge, без rebase), разреши конфликт и сдай задачу снова.`);
      }
    }
    // 2. The project's tests on the merged state.
    step("тесты");
    const run = await (deps.runTests ?? runShellTests)(plan.tests, dir, plan.testTimeoutMs);
    if (run.code !== 0) {
      if (tookBase) await git(dir, ["reset", "--keep", before]).catch(() => "");
      const why = run.timedOut ? `тесты не уложились в ${Math.round(plan.testTimeoutMs / 60_000)} мин` : `тесты красные (код выхода ${run.code ?? "—"})`;
      const after = tookBase ? ` после слияния с ${plan.base} (слияние отменено, ветка как была)` : "";
      return backToExecutor(deps, plan, config, by, why + after, `Команда: \`${plan.tests}\` в \`${dir}\`, ${Math.round(run.ms / 1000)} с.\n\nКонец вывода:\n\`\`\`\n${tail(run.output)}\n\`\`\``);
    }
    // 3. The branch into the base — the base the tests ran on (`baseBefore`), not the one there is now (PLG-178):
    // a base that moved during the tests would take a combination nobody tested, without any conflict.
    step("слияние в базу");
    const message = `Merge branch '${plan.branch}' into ${plan.base} (${plan.key})`;
    const head = (await git(dir, ["rev-parse", "HEAD"])).trim();
    const baseMoved = async (): Promise<MergeResult> => {
      if (tookBase) await git(dir, ["reset", "--keep", before]).catch(() => "");
      const now = (await git(plan.root, ["rev-parse", `refs/heads/${plan.base}`]).catch(() => "?")).trim();
      const commentId = comment(store, plan.taskId, `Влить и закрыть (${by}): не влито, ничего не менялось. База изменилась, пока шли тесты, — нажмите «влить и закрыть» ещё раз.\n\n${plan.base}: тесты прошли на ${baseBefore.slice(0, 9)}, сейчас ${now.slice(0, 9)}; ветка ${plan.branch}${tookBase ? " как была (слияние с базой отменено)" : " не тронута"}, задача в своём статусе.`);
      deps.log?.(`${plan.key}: не влито — база ${plan.base} изменилась, пока шли тесты`);
      return { kind: "refused", key: plan.key, reason: `база ${plan.base} изменилась, пока шли тесты, — нажмите «влить и закрыть» ещё раз`, commentId };
    };
    const where = plan.baseWorktree ?? plan.root;
    const baseNow = (await git(where, ["rev-parse", plan.baseWorktree ? "HEAD" : `refs/heads/${plan.base}`])).trim();
    if (baseNow !== baseBefore) return baseMoved();
    try {
      // The merge commit of the tested pair: the base as it was before the tests and the branch's head.
      const tree = (await git(plan.root, ["merge-tree", "--write-tree", baseBefore, head])).split("\n")[0]!.trim();
      commit = (await git(plan.root, [...id, "commit-tree", tree, "-p", baseBefore, "-p", head, "-m", message])).trim();
      if (plan.baseWorktree) {
        // Checked out: the folder moves with the ref; only from where it is, never over a newer base.
        await git(plan.baseWorktree, ["merge", "--ff-only", "--no-edit", commit]);
      } else {
        // Moves only if nobody moved the base since the tests.
        await git(plan.root, ["update-ref", "-m", `влить и закрыть ${plan.key}`, `refs/heads/${plan.base}`, commit, baseBefore]);
      }
    } catch (error) {
      if ((await git(where, ["rev-parse", plan.baseWorktree ? "HEAD" : `refs/heads/${plan.base}`]).catch(() => "")).trim() !== baseBefore) return baseMoved();
      if (tookBase) await git(dir, ["reset", "--keep", before]).catch(() => "");
      return { kind: "refused", key: plan.key, reason: `слияние в ${plan.base} не прошло: ${(error as Error).message.split("\n").slice(0, 2).join(" ")} — нажмите ещё раз` };
    }
  }
  // 4. Done and the archive of its workspaces and agents, now.
  step("архив");
  const task = store.tasks.getTask(plan.taskId)!;
  const current = store.tasks.listTaskLabels(plan.taskId).map((l) => l.labelId);
  domain.updateTask({ taskId: plan.taskId, ...(task.status !== "done" ? { status: "done" as const } : {}), labelIds: labelIds(store, task.projectId, current, [], [reworkLabel(config)]), authorName: MERGE_AUTHOR });
  const state = createRelayState(store.db);
  state.takeResume(plan.taskId);
  let archived: { workspaces: WorkspaceOutcome[]; agents: number };
  try {
    archived = await archiveTaskNow({ store, paseo: deps.paseo, taskId: plan.taskId, bases: [plan.base], git });
  } catch (error) {
    archived = { workspaces: [], agents: 0 };
    deps.log?.(`${plan.key}: архив после слияния не удался — ${(error as Error).message}`);
  }
  const what = plan.merged ? `ветка ${plan.branch} уже была в ${plan.base}` : `ветка ${plan.branch} влита в ${plan.base} (${plan.baseWhy}), коммит ${commit.slice(0, 9)}; тесты зелёные: \`${plan.tests}\``;
  const lines = archived.workspaces.length ? `\n\nРабочие места:\n${archived.workspaces.map(wsLine).join("\n")}${archived.agents ? `\nАгентов в архив: ${archived.agents}.` : ""}` : "";
  const commentId = comment(store, plan.taskId, `Влить и закрыть (${by}): ${what}. Задача Done. Push не делался — отправка в origin отдельно, по правилам проекта.${lines}`);
  deps.log?.(`${plan.key}: ${what}`);
  return { kind: "merged", key: plan.key, base: plan.base, branch: plan.branch, commit, already: plan.merged, workspaces: archived.workspaces, agents: archived.agents, commentId };
}

// ── One merge at a time, for the card and the CLI ──────────────────────

export interface MergeRunnerDeps {
  store: TasksApiStore;
  domain: TasksDomain;
  getPaseo: () => PaseoApi | null;
  ensurePaseo?: () => Promise<void>;
  git?: Git;
  runTests?: RunTests;
  log?: (message: string) => void;
}

interface Job {
  step: string;
  startedAt: number;
  done: Promise<MergeResult>;
}

export interface MergeRunner {
  check(taskId: string): Promise<MergeCloseState>;
  // Starts the merge (after any running one: git of one repository at a time); null — the task's merge is on already.
  start(taskId: string, by: string): { started: true; done: Promise<MergeResult> } | { started: false; error: string };
}

export function createMergeRunner(deps: MergeRunnerDeps): MergeRunner {
  const jobs = new Map<string, Job>();
  const last = new Map<string, string>();
  let queue: Promise<unknown> = Promise.resolve();
  const paseoNow = async (): Promise<PaseoApi | null> => {
    let paseo = deps.getPaseo();
    if (!paseo && deps.ensurePaseo) {
      await deps.ensurePaseo().catch(() => {});
      paseo = deps.getPaseo();
    }
    return paseo;
  };
  const idOf = (taskId: string) => deps.store.tasks.getTask(taskId)?.id ?? deps.store.tasks.getTaskByKey(taskId)?.id ?? taskId;
  return {
    async check(taskId) {
      const id = idOf(taskId);
      const empty = { reason: null, branch: null, base: null, tests: null, merged: false, step: null, last: last.get(id) ?? null };
      const job = jobs.get(id);
      if (job) return { ...empty, visible: true, state: "running", step: job.step };
      const paseo = await paseoNow();
      if (!paseo) return { ...empty, visible: false, state: "unavailable", reason: "Paseo ещё не доступен" };
      const prepared = await prepareMerge({ ...deps, paseo }, id);
      if (!prepared.ok) return { ...empty, visible: prepared.visible, state: "unavailable", reason: prepared.reason };
      const p = prepared.plan;
      return { ...empty, visible: true, state: "ready", branch: p.branch, base: p.base, tests: p.tests || null, merged: p.merged };
    },
    start(taskId, by) {
      const id = idOf(taskId);
      if (!deps.store.tasks.getTask(id)) return { started: false, error: `нет задачи ${taskId}` };
      if (jobs.has(id)) return { started: false, error: "слияние этой задачи уже идёт" };
      const job: Job = { step: "в очереди", startedAt: Date.now(), done: Promise.resolve(null as never) };
      const run = async (): Promise<MergeResult> => {
        const paseo = await paseoNow();
        if (!paseo) return { kind: "refused", key: null, reason: "Paseo ещё не доступен" };
        return mergeAndClose({ store: deps.store, domain: deps.domain, paseo, git: deps.git, runTests: deps.runTests, log: deps.log }, id, by, (step) => (job.step = step));
      };
      job.done = queue.then(run, run).catch((error: unknown): MergeResult => ({ kind: "refused", key: null, reason: `сбой: ${error instanceof Error ? error.message : String(error)}` })).then((result) => {
          last.set(id, resultText(result));
          return result;
        })
        .finally(() => jobs.delete(id));
      queue = job.done.catch(() => undefined);
      jobs.set(id, job);
      return { started: true, done: job.done };
    },
  };
}

let activeRunner: MergeRunner | null = null;

export function registerMergeRunner(runner: MergeRunner | null): void {
  activeRunner = runner;
}

export function mergeRunner(): MergeRunner | null {
  return activeRunner;
}

export function resultText(result: MergeResult): string {
  if (result.kind === "refused") return `${result.key ?? "?"}: не влито, ничего не менялось — ${result.reason}`;
  if (result.kind === "failed") return `${result.key}: не влито — ${result.reason}; задача в Todo, исполнителю`;
  const kept = result.workspaces.filter((w) => w.outcome === "kept");
  return `${result.key}: ${result.already ? `ветка ${result.branch} уже была в ${result.base}` : `ветка ${result.branch} влита в ${result.base}, ${result.commit.slice(0, 9)}`}; Done; рабочих мест в архив: ${result.workspaces.filter((w) => w.outcome === "archived").length}${kept.length ? `, оставлено: ${kept.map((w) => `${w.directory ?? w.workspaceId} — ${w.reason}`).join("; ")}` : ""}`;
}
