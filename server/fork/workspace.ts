// Fork (FORK.md): one workspace per task card. Every agent of a task —
// executor, retry, continuation, reviewer, a manual delegate — starts in the
// task's live workspace; a new one is created only when none is left.
import { existsSync, statSync } from "node:fs";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TaskThread } from "../types";

type PaseoApi = PluginHandlerContext["paseo"];
type WorkspaceHandle = ReturnType<PaseoApi["workspaces"]["ref"]>;

export interface LiveWorkspace {
  id: string;
  directory: string | null;
  kind: string | null;
  handle: WorkspaceHandle;
}

// Workspace ids of the task's threads, newest first, without repeats.
export function taskWorkspaceIds(threads: readonly Pick<TaskThread, "workspaceId" | "attachedAt">[]): string[] {
  const ids: string[] = [];
  for (const thread of [...threads].sort((a, b) => b.attachedAt.localeCompare(a.attachedAt))) {
    if (thread.workspaceId && !ids.includes(thread.workspaceId)) ids.push(thread.workspaceId);
  }
  return ids;
}

export interface WorkspaceInfo {
  directory: string | null;
  kind: string | null;
  archived: boolean;
  // The repository the workspace belongs to (a worktree's main checkout), and a worktree's branch
  // as Paseo named it — where the executor's work is found after its worktree is gone (PLG-68).
  projectRoot?: string | null;
  branch?: string | null;
}

export async function describeWorkspace(paseo: PaseoApi, workspaceId: string): Promise<WorkspaceInfo | null> {
  try {
    const ws = (await paseo.workspaces.ref(workspaceId).refresh()) as
      | { workspaceDirectory?: string; projectRootPath?: string; workspaceKind?: string; name?: string; title?: string | null; worktreeSlug?: string | null; archivingAt?: string | null; archivedAt?: string | null; status?: string }
      | null;
    if (!ws) return null;
    return {
      directory: ws.workspaceDirectory ?? ws.projectRootPath ?? null,
      kind: ws.workspaceKind ?? null,
      archived: Boolean(ws.archivingAt) || Boolean(ws.archivedAt) || ws.status === "archived",
      projectRoot: ws.projectRootPath ?? null,
      // `worktreeSlug` is the worktree folder's name, which is the branch for the relay's worktrees;
      // `name` is the workspace title when one is set (the relay always sets one), the branch only
      // without a title (WorkspaceDescriptorPayloadSchema; PLG-68 review round 1).
      branch: ws.workspaceKind === "worktree" ? ws.worktreeSlug || (ws.title ? null : ws.name) || null : null,
    };
  } catch {
    return null;
  }
}

// The folder is on disk. A worktree the executor removed after merging stays a live workspace in
// Paseo until its reconciliation archives it; an agent started there fails (PLG-68).
export function directoryExists(directory: string | null): boolean {
  if (!directory) return true; // unknown: Paseo decides
  try {
    return existsSync(directory) && statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

// The newest workspace of the task that still exists, is not archived and has its folder on disk.
export async function liveTaskWorkspace(paseo: PaseoApi, threads: readonly Pick<TaskThread, "workspaceId" | "attachedAt">[], prefer: string | null = null): Promise<LiveWorkspace | null> {
  const ids = taskWorkspaceIds(threads);
  const order = prefer ? [prefer, ...ids.filter((id) => id !== prefer)] : ids;
  for (const id of order) {
    const ws = await describeWorkspace(paseo, id);
    if (ws && !ws.archived && directoryExists(ws.directory)) return { id, directory: ws.directory, kind: ws.kind, handle: paseo.workspaces.ref(id) };
  }
  return null;
}

// The workspace delegate starts the agent in (merge point in server/domain.ts):
// a directory asked by the relay (the reviewer's own copy, §14.1), else the
// card's live workspace, else null and delegate creates one as upstream does.
export async function forkTaskWorkspace(
  paseo: PaseoApi,
  threads: readonly Pick<TaskThread, "workspaceId" | "attachedAt">[],
  input: object,
  title: string,
  project: { projectId: string },
): Promise<{ id: string; handle: Pick<WorkspaceHandle, "agents"> } | null> {
  const directory = (input as { forkWorkspaceDirectory?: string }).forkWorkspaceDirectory;
  if (directory) {
    const created = await paseo.workspaces.create({ title, source: { kind: "directory", path: directory, projectId: project.projectId } });
    return { id: created.id, handle: created };
  }
  const live = await liveTaskWorkspace(paseo, threads);
  if (live) return live; // retries and reworks keep the task's branch
  const source = (input as { forkWorktreeSource?: { kind: "worktree"; cwd: string; action: "branch-off"; baseBranch: string; worktreeSlug: string } }).forkWorktreeSource;
  if (source) {
    const created = await paseo.workspaces.create({ title, source: { ...source, projectId: project.projectId } });
    return { id: created.id, handle: created };
  }
  return null;
}
