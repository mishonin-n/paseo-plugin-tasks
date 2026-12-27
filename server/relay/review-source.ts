// Where the reviewer's copy is cut from (PLG-68). Usually the executor's workspace. An executor in a
// worktree may remove it after merging (DST-38: `git worktree remove` right after the report), and
// Paseo archives such a workspace a few seconds later: the reviewer then gets its copy from the
// repository the worktree belonged to — the commits named in the report are there — instead of a
// launch error and a retry on another provider.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TasksApiStore } from "../domain";
import { describeWorkspace, directoryExists } from "../fork/workspace";

type PaseoApi = PluginHandlerContext["paseo"];

export interface ReviewSource {
  // The folder the copy is cut from; null — nothing on disk to copy.
  dir: string | null;
  // The executor's folder that is no longer on disk (or "?" when its workspace is gone too); null — it is there.
  gone: string | null;
  // The executor worktree's branch (a hint for the copy when the report names no commit).
  branch: string | null;
}

// The root of the Paseo project the task's board project is linked to (as delegate finds it).
export async function taskProjectRoot(paseo: PaseoApi, store: TasksApiStore, taskId: string): Promise<string | null> {
  const task = store.tasks.getTask(taskId);
  const project = task ? store.tasks.getProject(task.projectId) : undefined;
  const link = project?.linkedBbProjectId;
  if (!link) return null;
  try {
    const { projects } = await paseo.projects.list();
    const found = projects.find((p) => p.projectId === link || p.projectRootPath === link || p.projectDisplayName === link);
    return found?.projectRootPath ?? null;
  } catch {
    return null;
  }
}

export async function reviewSource(paseo: PaseoApi, store: TasksApiStore, taskId: string, executorWorkspaceId: string | null): Promise<ReviewSource> {
  if (!executorWorkspaceId) return { dir: null, gone: null, branch: null };
  const ws = await describeWorkspace(paseo, executorWorkspaceId);
  if (ws?.directory && directoryExists(ws.directory)) return { dir: ws.directory, gone: null, branch: null };
  const roots = [ws?.projectRoot ?? null, await taskProjectRoot(paseo, store, taskId)];
  const dir = roots.find((root): root is string => Boolean(root) && root !== ws?.directory && directoryExists(root!)) ?? null;
  return { dir, gone: ws?.directory ?? "?", branch: ws?.branch ?? null };
}
