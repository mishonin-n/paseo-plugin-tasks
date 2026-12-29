// Fork (FORK.md): archived tasks are hidden from the board and `list`, not deleted (PLG-159, design §17,
// decision 12). The archive (server/fork/archive.ts) sets `tasks.archived_at`; `paseo-tasks list --archived`
// shows them; `show KEY` finds them as before. A task opened again shows at once (the column is read with
// its status) and the next archive pass clears it. Connected from server/store.ts (the filter),
// server/cli-runner.ts (`list --archived`) and server/bridge.ts (MCP `tasks_list.archived`).
import type { CliRunResult } from "../cli-runner";
import type { TasksApiStore, TasksDomain } from "../domain";
import type { Project, Task as ApiTask } from "../../shared/contract";

// The clause of upstream's listTasksPage: a task hidden by the archive stays out.
export const ARCHIVED_HIDDEN_SQL = "(t.archived_at IS NULL OR t.status NOT IN ('done', 'canceled'))";

export const ARCHIVED_HELP = `  list --archived                     List tasks the archive hid (closed, workspaces archived), newest first (--project, --search, --limit)`;

export const ARCHIVED_BOOLEAN_FLAGS = ["archived"] as const;

const LIMIT_DEFAULT = 100;
const LIMIT_MAX = 1000;

export interface ArchivedCliContext {
  store: TasksApiStore;
  domain: TasksDomain;
  wantJson: boolean;
  flag(name: string, ...aliases: string[]): string | undefined;
  selectProject(address: string | undefined): Project | undefined;
  fail(message: string, code: string): never;
}

export function isArchivedListCommand(cmd0: string | undefined, has: (name: string) => boolean): boolean {
  return cmd0 === "list" && has("archived");
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function listArchived(store: TasksApiStore, domain: TasksDomain, filters: { projectId?: string; search?: string; limit?: number } = {}): { tasks: (ApiTask & { archivedAt: string })[]; more: boolean } {
  const limit = filters.limit ?? LIMIT_DEFAULT;
  const clauses = ["t.archived_at IS NOT NULL", "t.status IN ('done', 'canceled')"];
  const params: Record<string, string | number> = {};
  if (filters.projectId !== undefined) {
    clauses.push("t.project_id = @projectId");
    params.projectId = filters.projectId;
  }
  const words = filters.search?.trim().split(/\s+/).filter(Boolean) ?? [];
  words.forEach((word, i) => {
    params[`search${i}`] = `%${escapeLike(word)}%`;
    clauses.push(`(t.title LIKE @search${i} ESCAPE '\\' OR t.description LIKE @search${i} ESCAPE '\\' OR (p.prefix || '-' || t.number) LIKE @search${i} ESCAPE '\\')`);
  });
  params.pageLimit = limit + 1;
  const rows = store.db
    .prepare<[Record<string, string | number>], { id: string; archived_at: string }>(
      `SELECT t.id, t.archived_at FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY t.archived_at DESC, t.id DESC LIMIT @pageLimit`,
    )
    .all(params);
  const tasks = rows.slice(0, limit).flatMap((row) => {
    const task = domain.getTask({ taskId: row.id }).task;
    return task ? [{ ...task, archivedAt: row.archived_at }] : [];
  });
  return { tasks, more: rows.length > limit };
}

export function runArchivedListCli(ctx: ArchivedCliContext): CliRunResult {
  const project = ctx.selectProject(ctx.flag("project"));
  const limitRaw = ctx.flag("limit");
  const limit = limitRaw ? Number(limitRaw) : LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) ctx.fail(`limit must be an integer between 1 and ${LIMIT_MAX}`, "invalid_limit");
  const { tasks, more } = listArchived(ctx.store, ctx.domain, { projectId: project?.id, search: ctx.flag("search", "query", "q"), limit });
  if (ctx.wantJson) return { exitCode: 0, stdout: JSON.stringify({ tasks, more, limit }) };
  if (tasks.length === 0) return { exitCode: 0, stdout: "No archived tasks." };
  const headers = ["KEY", "STATUS", "ARCHIVED", "TITLE"];
  const rows = tasks.map((t) => [t.key, t.status, t.archivedAt.slice(0, 10), t.title.replace(/\s+/gu, " ").trim()]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const render = (row: readonly string[]) => row.map((v, i) => (i === row.length - 1 ? v : v.padEnd(widths[i]!))).join("  ").trimEnd();
  const table = [render(headers), ...rows.map(render)].join("\n");
  return { exitCode: 0, stdout: more ? `${table}\n\nMore archived tasks than --limit ${limit}: narrow with --project or --search, or raise --limit (max ${LIMIT_MAX}).` : table };
}

// --- MCP (server/bridge.ts) ---

export const ARCHIVED_MCP_LIST_PROPERTIES = {
  archived: {
    type: "boolean",
    description: "List tasks the archive hid (closed, their workspaces archived) instead of the board's tasks; project, search and limit apply",
  },
} as const;

export function archivedMcpArgs(tool: string, args: Record<string, unknown>): string[] {
  return tool === "tasks_list" && args.archived === true ? ["--archived"] : [];
}
