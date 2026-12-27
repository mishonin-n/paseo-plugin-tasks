// Fork (PLG-89): a task may override its executor preset's base with a standalone
// «База: integration/android» line. Examples in fenced code are not configuration.
import { execFile } from "node:child_process";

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
export async function resolveTaskBase(root: string, branch: string): Promise<string> {
  if (branch === "HEAD" || branch.startsWith("-") || branch.startsWith("refs/")) throw new Error(`Некорректная базовая ветка «${branch}»`);
  await git(root, ["check-ref-format", `refs/heads/${branch}`]);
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
  const advertised = await git(root, ["ls-remote", "--heads", "origin", local]).catch(() => "");
  if (!advertised.split("\n").some((line) => line.split(/\s+/)[1] === local)) throw new Error(`Базовая ветка «${branch}» не найдена ни локально, ни в origin`);
  await git(root, ["fetch", "--no-tags", "origin", `${local}:${remote}`]);
  if (!(await exists(remote))) throw new Error(`Не удалось получить базовую ветку «${branch}» из origin`);
  return remote;
}

export interface ReviewBase {
  branch: string | null;
  ref: string | null;
  error: string | null;
}

// The reviewer's base (PLG-89 review round 2): a task's own base is resolved with the same rule
// as the executor's worktree, so the three-dot diff starts where the task branch did. Refs only
// move forward, so a ref resolved later is the executor's start point or one of its descendants.
// Without a declaration the executor preset's base stays a plain branch name.
export async function reviewBase(
  description: string | null | undefined,
  presetBase: string | null,
  projectRoot: () => Promise<string | null>,
  fallbackDir: string | null,
): Promise<ReviewBase> {
  let branch: string | null;
  try {
    branch = taskBaseBranch(description);
  } catch (error) {
    return { branch: "из описания задачи", ref: null, error: (error as Error).message };
  }
  if (!branch) return { branch: presetBase, ref: null, error: null };
  const root = (await projectRoot().catch(() => null)) ?? fallbackDir;
  if (!root) return { branch, ref: null, error: "Не найден репозиторий проекта для базовой ветки" };
  try {
    return { branch, ref: await resolveTaskBase(root, branch), error: null };
  } catch (error) {
    return { branch, ref: null, error: (error as Error).message };
  }
}
