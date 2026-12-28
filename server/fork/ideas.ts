// Fork: agents' proposals (ideas) from the CLI and MCP — list, accept, dismiss (PLG-109, FORK.md).
// An idea is a task with idea = 1: upstream keeps it off `list`, search and the relay, and only the
// composer pill accepts or dismisses it. The product of a project decides which tasks to start, so
// these commands give agents the same two actions. Connected from server/cli-runner.ts with one line
// and from server/bridge.ts (MCP) with the helpers at the end of this file.
import type { CliRunResult } from "../cli-runner";
import type { TasksApiStore, TasksDomain } from "../domain";
import type { Project, Task as ApiTask } from "../../shared/contract";
import type { TaskStatus } from "../../shared/constants";

export const IDEAS_HELP = `  list --ideas                        List agents' proposals (ideas) instead of tasks (--project, --search, --status, --limit)
  update <key> --accept               Accept a proposal: it becomes a task in its own status, or --status (backlog, todo, in_progress, on_hold); --priority
  update <key> --dismiss --reason "…" Dismiss a proposal: Canceled, the reason goes to a comment`;

// Flags without a value, so `--accept KEY` does not take KEY as the flag's value.
export const IDEAS_BOOLEAN_FLAGS = ["ideas", "accept", "dismiss"] as const;

// Statuses an accepted idea may start in: the work is not done or under review yet.
const ACCEPT_STATUSES: readonly TaskStatus[] = ["backlog", "todo", "in_progress", "on_hold"];
const PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
const LIMIT_DEFAULT = 100;
const LIMIT_MAX = 500;

// Flags of a plain `update` that --accept / --dismiss do not take: run a separate update for them.
const OTHER_UPDATE_FLAGS = [
  "title", "name", "subject", "description", "body", "details", "text", "content", "description-file",
  "due", "due-date", "no-due", "parent", "no-parent", "label", "labels", "add-label", "remove-label", "stage",
] as const;

export interface IdeasCliContext {
  store: TasksApiStore;
  domain: TasksDomain;
  wantJson: boolean;
  invokingThreadId: string | undefined;
  flag(name: string, ...aliases: string[]): string | undefined;
  has(name: string): boolean;
  repeatable(name: string, ...aliases: string[]): string[];
  // The upstream CLI's own helpers, so errors and lookups read the same as the rest of paseo-tasks.
  selectProject(address: string | undefined): Project | undefined;
  resolveTask(address: string): ApiTask;
  fail(message: string, code: string): never;
}

// The commands this module takes over; null — not ours, upstream goes on.
export function isIdeasCommand(cmd0: string | undefined, has: (name: string) => boolean): boolean {
  if (cmd0 === "list") return has("ideas");
  if (cmd0 === "update") return has("accept") || has("dismiss");
  return false;
}

export async function runIdeasCli(cmd0: string, cmd1: string | undefined, ctx: IdeasCliContext): Promise<CliRunResult> {
  if (cmd0 === "list") return listIdeasCli(ctx);
  return updateIdeaCli(cmd1, ctx);
}

export interface ListIdeasFilters {
  projectId?: string;
  statuses?: readonly TaskStatus[];
  search?: string;
  limit?: number;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

// Ideas, newest first. Search works as in `list --search`: every word in the key, title or description.
export function listIdeas(store: TasksApiStore, domain: TasksDomain, filters: ListIdeasFilters = {}): { tasks: ApiTask[]; more: boolean } {
  const limit = filters.limit ?? LIMIT_DEFAULT;
  const clauses = ["t.idea = 1"];
  const params: Record<string, string | number> = {};
  if (filters.projectId !== undefined) {
    clauses.push("t.project_id = @projectId");
    params.projectId = filters.projectId;
  }
  if (filters.statuses !== undefined && filters.statuses.length > 0) {
    clauses.push(`t.status IN (${filters.statuses.map((status, i) => { params[`status${i}`] = status; return `@status${i}`; }).join(", ")})`);
  }
  const words = filters.search?.trim().split(/\s+/).filter(Boolean) ?? [];
  words.forEach((word, i) => {
    params[`search${i}`] = `%${escapeLike(word)}%`;
    clauses.push(`(t.title LIKE @search${i} ESCAPE '\\' OR t.description LIKE @search${i} ESCAPE '\\' OR (p.prefix || '-' || t.number) LIKE @search${i} ESCAPE '\\')`);
  });
  params.pageLimit = limit + 1;
  const rows = store.db
    .prepare<[Record<string, string | number>], { id: string }>(
      `SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY t.created_at DESC, t.id DESC LIMIT @pageLimit`,
    )
    .all(params);
  const tasks = rows
    .slice(0, limit)
    .map((row) => domain.getTask({ taskId: row.id }).task)
    .filter((task): task is ApiTask => task !== null);
  return { tasks, more: rows.length > limit };
}

function listIdeasCli(ctx: IdeasCliContext): CliRunResult {
  const project = ctx.selectProject(ctx.flag("project"));
  const statuses = ctx.repeatable("status", "statuses", "state") as TaskStatus[];
  const limitRaw = ctx.flag("limit");
  const limit = limitRaw ? Number(limitRaw) : LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) {
    ctx.fail(`limit must be an integer between 1 and ${LIMIT_MAX}`, "invalid_limit");
  }
  const { tasks, more } = listIdeas(ctx.store, ctx.domain, {
    projectId: project?.id,
    statuses,
    search: ctx.flag("search", "query", "q"),
    limit,
  });
  const labelNames = new Map<string, string>();
  for (const projectId of new Set(tasks.map((task) => task.projectId))) {
    for (const label of ctx.domain.listLabels({ projectId }).labels) labelNames.set(label.id, label.name);
  }
  const enriched = tasks.map((task) => ({ ...task, labels: task.labelIds.map((id) => labelNames.get(id) ?? id) }));
  if (ctx.wantJson) {
    return { exitCode: 0, stdout: JSON.stringify({ tasks: enriched, more, limit }) };
  }
  const table = formatRows(enriched);
  return {
    exitCode: 0,
    stdout: more ? `${table}\n\nMore proposals than --limit ${limit}: narrow with --project or --search, or raise --limit (max ${LIMIT_MAX}).` : table,
  };
}

function formatRows(tasks: readonly (ApiTask & { labels: string[] })[]): string {
  if (tasks.length === 0) return "No proposals.";
  const headers = ["KEY", "STATUS", "CREATED", "TITLE", "LABELS"];
  const rows = tasks.map((task) => [task.key, task.status, task.createdAt.slice(0, 10), oneLine(task.title), task.labels.join(", ") || "-"]);
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map((row) => row[i]!.length)));
  const render = (row: readonly string[]) => row.map((value, i) => (i === row.length - 1 ? value : value.padEnd(widths[i]!))).join("  ").trimEnd();
  return [render(headers), ...rows.map(render)].join("\n");
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

async function updateIdeaCli(target: string | undefined, ctx: IdeasCliContext): Promise<CliRunResult> {
  const accept = ctx.has("accept");
  const dismiss = ctx.has("dismiss");
  if (accept && dismiss) ctx.fail("use one of --accept or --dismiss", "invalid_option");
  if (!target) ctx.fail("missing required <key-or-id>", "missing_required");
  const task = ctx.resolveTask(target!);
  const extra = OTHER_UPDATE_FLAGS.filter((name) => ctx.flag(name) !== undefined || ctx.has(name));
  if (extra.length > 0) {
    ctx.fail(`--${accept ? "accept" : "dismiss"} does not take --${extra.join(", --")}; change those with a separate paseo-tasks update`, "invalid_option");
  }
  // Only a proposal is accepted or dismissed: on a task nothing changes.
  if (!task.idea) {
    ctx.fail(`${task.key} is not a proposal (idea); it is already a task in ${task.status}`, "not_an_idea");
  }
  const authorName = ctx.invokingThreadId ? `agent (${ctx.invokingThreadId})` : "cli";
  return accept ? acceptIdea(task, ctx, authorName) : dismissIdea(task, ctx, authorName);
}

function acceptIdea(task: ApiTask, ctx: IdeasCliContext, authorName: string): CliRunResult {
  if (ctx.flag("reason") !== undefined) ctx.fail("--reason goes with --dismiss; to note why it is accepted, add a comment", "invalid_option");
  const status = ctx.flag("status", "state") as TaskStatus | undefined;
  if (status !== undefined && !ACCEPT_STATUSES.includes(status)) {
    ctx.fail(`an accepted proposal starts in one of ${ACCEPT_STATUSES.join(", ")}; got "${status}" (to drop it, use --dismiss)`, "invalid_status");
  }
  const priority = ctx.flag("priority") as (typeof PRIORITIES)[number] | undefined;
  if (priority !== undefined && !PRIORITIES.includes(priority)) {
    ctx.fail(`invalid priority "${priority}"; expected one of ${PRIORITIES.join(", ")}`, "invalid_priority");
  }
  const updated = ctx.domain.updateTask({ taskId: task.id, idea: false, status, priority, authorName });
  if (!updated.ok) ctx.fail(updated.error.message, "update_failed");
  const result = (updated as { task: ApiTask }).task;
  return {
    exitCode: 0,
    stdout: ctx.wantJson ? JSON.stringify({ task: result }) : `Accepted ${result.key}  ${result.title} — a task in ${result.status}`,
  };
}

async function dismissIdea(task: ApiTask, ctx: IdeasCliContext, authorName: string): Promise<CliRunResult> {
  const reason = ctx.flag("reason")?.trim();
  if (!reason) ctx.fail('--dismiss needs --reason "…": why the proposal is dropped (a duplicate of KEY, not needed, …)', "missing_required");
  const other = (["status", "state", "priority"] as const).filter((name) => ctx.flag(name) !== undefined);
  if (other.length > 0) ctx.fail(`--dismiss sets Canceled; it does not take --${other.join(", --")}`, "invalid_option");
  const updated = ctx.domain.updateTask({ taskId: task.id, idea: false, status: "canceled", authorName });
  if (!updated.ok) ctx.fail(updated.error.message, "update_failed");
  await ctx.domain.createComment({
    taskId: task.id,
    kind: ctx.invokingThreadId ? "agent" : "user",
    authorName,
    presetName: null,
    threadId: ctx.invokingThreadId ?? null,
    body: `Proposal dismissed: ${reason}`,
    notify: false,
    awaitDelivery: true,
  });
  const result = ctx.domain.getTask({ taskId: task.id }).task ?? (updated as { task: ApiTask }).task;
  return {
    exitCode: 0,
    stdout: ctx.wantJson ? JSON.stringify({ task: result, reason }) : `Dismissed ${result.key}  ${result.title} — Canceled: ${reason}`,
  };
}

// --- MCP (server/bridge.ts) ---

export const IDEAS_MCP_LIST_PROPERTIES = {
  ideas: {
    type: "boolean",
    description: "List agents' proposals (ideas) instead of tasks; project, search, status and limit apply",
  },
} as const;

export const IDEAS_MCP_UPDATE_PROPERTIES = {
  accept: {
    type: "boolean",
    description: "Accept a proposal (idea): it becomes a task in its own status, or in status (backlog, todo, in_progress, on_hold); fails on a task that is not a proposal",
  },
  dismiss: {
    type: "boolean",
    description: "Dismiss a proposal (idea): status Canceled, reason in a comment; needs reason",
  },
  reason: {
    type: "string",
    description: "Why the proposal is dismissed (with dismiss)",
  },
} as const;

// The CLI flags of the MCP arguments above.
export function ideasMcpArgs(tool: string, args: Record<string, unknown>): string[] {
  const argv: string[] = [];
  if (tool === "tasks_list" && args.ideas === true) argv.push("--ideas");
  if (tool === "tasks_update") {
    if (args.accept === true) argv.push("--accept");
    if (args.dismiss === true) argv.push("--dismiss");
    if (typeof args.reason === "string") argv.push("--reason", args.reason);
  }
  return argv;
}
