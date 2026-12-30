// Fork (PLG-89): a task may override its executor preset's base with a standalone
// «База: integration/android» line. Examples in fenced code are not configuration.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { nestedRepos } from "./review-copy";

// The branch is in neither the local heads nor origin of a repository (PLG-180: the next repository is tried).
export class TaskBaseNotFound extends Error {}

export function taskBaseBranch(description: string | null | undefined): string | null {
  const values: string[] = [];
  let fence: string | null = null;
  for (const line of (description ?? "").split(/\r?\n/)) {
    const marker = line.trim().match(/^(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1]![0]!;
      else if (marker[1]![0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const match = line.match(/^\s*База\s*:\s*(.*?)\s*$/i);
    if (match) values.push(match[1]!.replace(/^`([^`]+)`$/, "$1"));
  }
  if (!values.length) return null;
  if (values.length !== 1 || !values[0] || /\s|`/.test(values[0])) throw new Error("Нужна одна строка «База: <имя ветки>» в описании задачи");
  return values[0]!;
}

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", root, ...args], { timeout: 20_000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout) => {
      if (error) reject(new Error(`git ${args[0]}: ${error.message}`));
      else resolve(stdout.trim());
    });
  });
}

// Return an unambiguous ref for Paseo. Never accept tags, revisions, options or
// HEAD as a branch. Local head first unless it is merely behind the cached origin ref;
// an origin-only branch is fetched when not cached locally.
export async function resolveTaskBase(root: string, branch: string, options: { network?: boolean } = {}): Promise<string> {
  await checkBranchName(root, branch);
  const local = `refs/heads/${branch}`;
  const remote = `refs/remotes/origin/${branch}`;
  const exists = (ref: string) => git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).then(() => true, () => false);
  const hasRemote = await exists(remote);
  if (await exists(local)) {
    // A local branch that only lags the cached origin ref would start the task from a stale base.
    const behind = hasRemote && (await git(root, ["merge-base", "--is-ancestor", local, remote]).then(() => true, () => false))
      && (await git(root, ["rev-parse", local])) !== (await git(root, ["rev-parse", remote]));
    return behind ? remote : local;
  }
  if (hasRemote) return remote;
  const notFound = () => new TaskBaseNotFound(`Базовая ветка «${branch}» не найдена ни локально, ни в origin`);
  if (options.network === false) throw notFound();
  const advertised = await git(root, ["ls-remote", "--heads", "origin", local]).catch(() => "");
  if (!advertised.split("\n").some((line) => line.split(/\s+/)[1] === local)) throw notFound();
  await git(root, ["fetch", "--no-tags", "origin", `${local}:${remote}`]);
  if (!(await exists(remote))) throw new Error(`Не удалось получить базовую ветку «${branch}» из origin`);
  return remote;
}

async function checkBranchName(root: string, branch: string): Promise<void> {
  if (branch === "HEAD" || branch.startsWith("-") || branch.startsWith("refs/")) throw new Error(`Некорректная базовая ветка «${branch}»`);
  await git(root, ["check-ref-format", `refs/heads/${branch}`]);
}

// The repositories of relay.json `merge.repos` (their main folders) inside the project's root (PLG-180).
// Read loosely: merge-close.ts checks the section, a broken one only leaves these out.
export function mergeRepoPaths(merge: unknown, root: string): string[] {
  const repos = merge && typeof merge === "object" ? (merge as { repos?: unknown }).repos : null;
  if (!repos || typeof repos !== "object") return [];
  return Object.keys(repos).filter((path) => isAbsolute(path) && isInside(root, path));
}

function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// The repositories nested in the project (PLG-180): relay.json `merge.repos` inside the root and the git
// folders one or two levels below it (plugins/<name>); worktrees (a .git file) are not repositories.
export async function nestedBaseRepos(root: string, mergeRepos: readonly string[] = []): Promise<string[]> {
  const listed = mergeRepos.filter((path) => isInside(root, path) && existsSync(resolve(path, ".git")));
  return [...new Set([...listed, ...(await nestedRepos(root))].map((path) => resolve(path)))].filter((path) => path !== resolve(root));
}

export interface FoundTaskBase {
  // The repository the base was found in: the project's root or a repository nested in it.
  repo: string;
  ref: string;
  // The base is in a nested repository, not in the project's root.
  nested: boolean;
}

// Where the task's base is (PLG-180): the project's repository first, as before; a branch it does not
// have is looked for in the repositories nested in the project — the local heads and cached origin refs
// first, then origin itself. One nested repository with the branch — the task's repository; several —
// the line is ambiguous; none — the old refusal.
export async function findTaskBase(root: string, branch: string, mergeRepos: readonly string[] = []): Promise<FoundTaskBase> {
  try {
    return { repo: root, ref: await resolveTaskBase(root, branch), nested: false };
  } catch (error) {
    if (!(error instanceof TaskBaseNotFound)) throw error;
  }
  const repos = await nestedBaseRepos(root, mergeRepos);
  for (const network of [false, true]) {
    const found: FoundTaskBase[] = [];
    for (const repo of repos) {
      const ref = await resolveTaskBase(repo, branch, { network }).catch(() => null);
      if (ref) found.push({ repo, ref, nested: true });
    }
    if (found.length > 1) throw new Error(`Базовая ветка «${branch}» есть в нескольких вложенных репозиториях проекта (${found.map((f) => f.repo).join(", ")}) — какой из них, по строке не понять`);
    if (found.length === 1) return found[0]!;
  }
  throw new TaskBaseNotFound(`Базовая ветка «${branch}» не найдена ни локально, ни в origin — ни в репозитории проекта${repos.length ? `, ни во вложенных (${repos.join(", ")})` : ""}`);
}

// The commit a ref points at now, or null (PLG-102: the base's commit when an executor starts in a
// shared folder and branches off it itself).
export async function refCommit(root: string, ref: string): Promise<string | null> {
  return git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).catch(() => null) || null;
}

// The commit a task worktree was created at: the oldest entry of its own HEAD reflog. Read from the
// worktree, not from the base ref: Paseo fetches an origin base while creating the worktree, and
// both base refs may move afterwards (PLG-89 review round 3).
export async function worktreeStart(dir: string): Promise<string | null> {
  const log = await git(dir, ["log", "-g", "--format=%H", "HEAD"]).catch(() => "");
  return log.split("\n").filter(Boolean).at(-1) ?? null;
}

export interface ReviewBase {
  branch: string | null;
  // What the reviewer diffs from: a commit when an executor start is recorded, else the base ref.
  ref: string | null;
  // The recorded start of the executor's branch behind `ref`.
  start: string | null;
  error: string | null;
  // The nested repository the base is in (PLG-180); null — the project's root (or no base).
  repo?: string | null;
}

// The point of the base the work at `head` stands on. A recorded start counts when `head` grew from
// it (a branch continued in a new worktree did not grow from that worktree's start). The base refs
// only move the point forward, when the executor merged or rebased onto a newer base.
async function basePoint(root: string, branch: string, starts: readonly string[], head: string): Promise<{ commit: string; start: string } | null> {
  const isAncestor = (a: string, b: string) => git(root, ["merge-base", "--is-ancestor", a, b]).then(() => true, () => false);
  let start: string | null = null;
  for (const commit of starts) {
    if ((await isAncestor(commit, head)) && (!start || (await isAncestor(start, commit)))) start = commit;
  }
  if (!start) return null;
  let commit = start;
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    if (await isAncestor(head, ref)) continue; // the work is already in the base: its own tip is no base point
    const common = await git(root, ["merge-base", ref, head]).catch(() => "");
    if (common && (await isAncestor(commit, common))) commit = common;
  }
  return { commit, start };
}

// The reviewer's base (PLG-89): for a task's own base, the commit its executor started from, as
// recorded at launch. Runs without a record (older ones) get the ref `findTaskBase` picks now.
// Without a declaration the executor preset's base stays a plain branch name. The base may be in a
// repository nested in the project (PLG-180): the recorded start is looked for there too, against the
// heads of the copy's repositories (`heads`, the root's first).
export async function reviewBase(input: {
  description: string | null | undefined;
  presetBase: string | null;
  projectRoot: () => Promise<string | null>;
  fallbackDir: string | null;
  // Executor runs of the task, oldest first, and the commit under review.
  runs: readonly { baseBranch: string | null; baseCommit: string | null }[];
  head: string | null;
  heads?: readonly string[];
  // relay.json `merge.repos` paths (PLG-180).
  mergeRepos?: readonly string[];
}): Promise<ReviewBase> {
  let branch: string | null;
  try {
    branch = taskBaseBranch(input.description);
  } catch (error) {
    return { branch: "из описания задачи", ref: null, start: null, error: (error as Error).message };
  }
  if (!branch) return { branch: input.presetBase, ref: null, start: null, error: null };
  const root = (await input.projectRoot().catch(() => null)) ?? input.fallbackDir;
  if (!root) return { branch, ref: null, start: null, error: "Не найден репозиторий проекта для базовой ветки" };
  const starts = [...new Set(input.runs.flatMap((run) => (run.baseBranch === branch && run.baseCommit ? [run.baseCommit] : [])))];
  const heads = [...new Set([input.head, ...(input.heads ?? [])].filter((h): h is string => Boolean(h)))];
  if (starts.length && heads.length) {
    const hasStart = async (repo: string) => {
      for (const commit of starts) if (await refCommit(repo, commit)) return true;
      return false;
    };
    for (const repo of [root, ...(await nestedBaseRepos(root, input.mergeRepos ?? []))]) {
      if (repo !== root && !(await hasStart(repo))) continue;
      for (const head of repo === root ? heads.slice(0, 1) : heads) {
        const point = await basePoint(repo, branch, starts, head);
        if (point) return { branch, ref: point.commit, start: point.start, error: null, repo: repo === root ? null : repo };
      }
    }
  }
  try {
    const found = await findTaskBase(root, branch, input.mergeRepos ?? []);
    return { branch, ref: found.ref, start: null, error: null, repo: found.nested ? found.repo : null };
  } catch (error) {
    return { branch, ref: null, start: null, error: (error as Error).message };
  }
}
