// Fork: a task waits until a moment (PLG-35, design/README.md §15a, FORK.md). The task stands in Todo
// with `waiting`; the time is a row of the relay's own table `relay_waits` (state.ts). Until then the
// queue and todoMin pass it by (the label); at the time the relay takes `waiting` off, says so in the
// task and the feed, and the queue gives it out — a continuation of its executor if one stopped to wait.
// CLI: `paseo-tasks update KEY --wait-until <time> [--reason "…"]`, `--no-wait`; MCP: tasks_update
// `waitUntil`, `waitReason`. Connected from server/cli-runner.ts and server/bridge.ts with one line each.
import type { CliRunResult } from "../cli-runner";
import type { TasksApiStore, TasksDomain } from "../domain";
import type { Task as ApiTask } from "../../shared/contract";
import type { TaskStatus } from "../../shared/constants";
import { ALL_PROJECTS } from "../relay/board";
import { labelName, readRelayConfig, type ChainConfig } from "../relay/config";
import { createRelayState, type WaitRow } from "../relay/state";
import { chainTimeZone, localTimeZone } from "../relay/time";
import { formatWaitTime, zoneParts } from "../../shared/wait-time";

export { formatWaitTime };

export const WAIT_HELP = `  update <key> --wait-until <time> [--reason "…"]
                                      Hold the task in Todo with \`waiting\` until <time>: the relay takes the label off then
                                      («Дождалась срока»), the queue gives it out. <time>: "2027-01-10 09:00", 10.01.2027,
                                      2027-01-10 (00:00), 24h, 14d, 30m, or ISO with an offset. Local time is the zone of the relay
                                      chain that serves the task's project.
  update <key> --no-wait               Take the wait off now (the label too); the status stays`;

export const WAIT_BOOLEAN_FLAGS = ["no-wait"] as const;

// From these the task goes to Todo to wait; On Hold waits for people, In Review for its check.
const WAIT_FROM: readonly TaskStatus[] = ["backlog", "todo", "in_progress"];

// Flags of a plain `update` that --wait-until / --no-wait do not take: run a separate update for them.
const OTHER_UPDATE_FLAGS = [
  "status", "state", "priority", "title", "name", "subject", "description", "body", "details", "text", "content", "description-file",
  "due", "due-date", "no-due", "parent", "no-parent", "label", "labels", "add-label", "remove-label", "stage", "accept", "dismiss",
] as const;

const MINUTE = 60_000;

// ── Time ────────────────────────────────────────────────────────────────

// The zone wait times are read and shown in: the zone of the relay chain that serves the task's
// project (a chain naming the project before one with "*"; relay.json `timezone`, else its work hours'
// zone — time.ts chainTimeZone), else this machine's zone (the company's — UTC+5 on the owner's
// machine; company/settings.md). The relay reads the same zone for the chain it runs (decide.ts), so
// the time a task was given is the time it is woken at.
export { localTimeZone };

export function chainOfProject<C extends Pick<ChainConfig, "enabled" | "projects">>(chains: readonly C[], prefix: string): C | undefined {
  const on = chains.filter((c) => c.enabled);
  const wanted = prefix.toUpperCase();
  return on.find((c) => c.projects.some((p) => p.toUpperCase() === wanted)) ?? on.find((c) => c.projects.includes(ALL_PROJECTS));
}

/** The zone of the task's project (its prefix, "PRO"); without a prefix — the first enabled chain's. */
export function waitTimeZone(dataDir?: string, prefix?: string): string {
  if (dataDir) {
    const loaded = readRelayConfig(dataDir);
    if (loaded.status === "ok") {
      const chains = loaded.config.chains;
      const chain = prefix === undefined ? (chains.find((c) => c.enabled) ?? chains[0]) : chainOfProject(chains, prefix);
      if (chain) return chainTimeZone(chain);
    }
  }
  return localTimeZone();
}

// Wall time in a zone → epoch ms; null for a date that does not exist (31.02) and for a time the
// zone skips (02:30 on the night clocks go forward): read back, it must be the same wall time.
function fromWallTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let at = wall;
  // Two rounds settle the zone's offset, also across a DST change.
  for (let i = 0; i < 2; i += 1) {
    const p = zoneParts(at, timeZone);
    at += wall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  }
  const back = zoneParts(at, timeZone);
  if (back.year !== year || back.month !== month || back.day !== day || back.hour !== hour || back.minute !== minute) return null;
  return at;
}

/** "2027-01-10 09:00", "10.01.2027 09:00", "2027-01-10", "24h", "+14d", "30m", ISO with Z/offset → epoch ms. */
export function parseWaitUntil(value: string, now: number, timeZone: string): number | null {
  const text = value.trim();
  const relative = /^\+?(\d+)\s*([mhd])$/i.exec(text);
  if (relative) return now + Number(relative[1]) * { m: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE }[relative[2]!.toLowerCase() as "m" | "h" | "d"];
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(text);
  if (iso) return fromWallTime(Number(iso[1]), Number(iso[2]), Number(iso[3]), Number(iso[4] ?? 0), Number(iso[5] ?? 0), timeZone);
  const ru = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(text);
  if (ru) return fromWallTime(Number(ru[3]), Number(ru[2]), Number(ru[1]), Number(ru[4] ?? 0), Number(ru[5] ?? 0), timeZone);
  // ISO with Z or an offset: read by parts, not Date.parse — it moves 31.02 to 03.03 without a word.
  const abs = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/i.exec(text);
  if (abs) {
    const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) => Number(abs[i] ?? 0)) as [number, number, number, number, number, number];
    const ms = Number((abs[7] ?? "").padEnd(3, "0"));
    if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
    const wall = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    const d = new Date(wall);
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
    if (!abs[8]) return wall;
    const offsetHours = Number(abs[9]);
    const offsetMinutes = Number(abs[10]);
    if (offsetHours > 23 || offsetMinutes > 59) return null;
    return wall - (abs[8] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * MINUTE;
  }
  return null;
}

/** «Ждёт до 10.01.2027 09:00: причина» — the line the task gets; the handoff does not take such a wait off. */
export function waitLine(key: string, until: number | string, timeZone: string, reason: string | null): string {
  return `Ждёт до ${formatWaitTime(until, timeZone)}${reason ? `: ${reason}` : ""}. Эстафета снимет \`waiting\` сама в срок; снять раньше — \`paseo-tasks update ${key} --no-wait\`.`;
}

export function waitedLine(row: Pick<WaitRow, "until" | "reason">, timeZone: string): string {
  return `Дождалась срока ${formatWaitTime(row.until, timeZone)}${row.reason ? ` (${row.reason})` : ""}: эстафета сняла \`waiting\`, задача в очереди.`;
}

/** The board's marks (tasks.relay_waits): each wait in the zone of its task's chain, as it was given. */
export function boardWaits(store: TasksApiStore, rows: readonly WaitRow[]): { taskId: string; until: string; reason: string | null; timeZone: string }[] {
  const zones = new Map<string, string>();
  return rows.map((w) => {
    const task = store.tasks.getTask(w.taskId);
    const prefix = task ? store.tasks.getProject(task.projectId)?.prefix : undefined;
    const key = prefix ?? "";
    if (!zones.has(key)) zones.set(key, prefix === undefined ? waitTimeZone(store.dataDir) : waitTimeZone(store.dataDir, prefix));
    return { taskId: w.taskId, until: w.until, reason: w.reason, timeZone: zones.get(key)! };
  });
}

// ── CLI ─────────────────────────────────────────────────────────────────

export interface WaitCliContext {
  store: TasksApiStore;
  domain: TasksDomain;
  wantJson: boolean;
  invokingThreadId: string | undefined;
  now?: number;
  flag(name: string, ...aliases: string[]): string | undefined;
  has(name: string): boolean;
  resolveTask(address: string): ApiTask;
  fail(message: string, code: string): never;
}

export function isWaitCommand(cmd0: string | undefined, flag: (name: string) => string | undefined, has: (name: string) => boolean): boolean {
  return cmd0 === "update" && (flag("wait-until") !== undefined || has("no-wait"));
}

function waitingLabelId(store: TasksApiStore, projectId: string): string {
  const loaded = readRelayConfig(store.dataDir);
  const name = loaded.status === "ok" ? labelName(loaded.config, "waiting") : "waiting";
  const found = store.tasks.listLabels(projectId).find((l) => l.name.toLowerCase() === name.toLowerCase());
  return found ? found.id : store.tasks.createLabel({ projectId, name, color: "gray" }).id;
}

export function runWaitCli(target: string | undefined, ctx: WaitCliContext): CliRunResult {
  const until = ctx.flag("wait-until");
  const off = ctx.has("no-wait");
  if (until !== undefined && off) ctx.fail("use one of --wait-until or --no-wait", "invalid_option");
  if (!target) ctx.fail("missing required <key-or-id>", "missing_required");
  const extra = OTHER_UPDATE_FLAGS.filter((name) => ctx.flag(name) !== undefined || ctx.has(name));
  if (extra.length > 0) {
    ctx.fail(`--${off ? "no-wait" : "wait-until"} does not take --${extra.join(", --")}; change those with a separate paseo-tasks update`, "invalid_option");
  }
  const task = ctx.resolveTask(target!);
  if (task.idea) ctx.fail(`${task.key} is a proposal (idea); accept it first`, "not_a_task");
  const authorName = ctx.invokingThreadId ? `agent (${ctx.invokingThreadId})` : "cli";
  const state = createRelayState(ctx.store.db);
  const tz = waitTimeZone(ctx.store.dataDir, ctx.store.tasks.getProject(task.projectId)?.prefix ?? task.key.replace(/-\d+$/, ""));
  const now = ctx.now ?? Date.now();
  const labelId = waitingLabelId(ctx.store, task.projectId);
  const labels = new Set(ctx.store.tasks.listTaskLabels(task.id).map((l) => l.labelId));

  if (off) {
    const had = state.getWait(task.id);
    state.takeWait(task.id);
    // Still waits for other tasks (PLG-157, task_blocks): the shared label stays until they are Done.
    const blocked = ctx.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_blocks'").get()
      && ctx.store.db.prepare("SELECT 1 FROM task_blocks WHERE task_id = ? AND resolved_at IS NULL").get(task.id);
    if (!blocked) labels.delete(labelId);
    const updated = ctx.domain.updateTask({ taskId: task.id, labelIds: [...labels], authorName });
    if (!updated.ok) ctx.fail(updated.error.message, "update_failed");
    const text = (had ? `Ожидание до ${formatWaitTime(had.until, tz)} снято раньше срока.` : blocked ? "Ожидания по сроку не было." : "Ожидания по сроку не было; метка `waiting` снята.")
      + (blocked ? " Задача ещё ждёт других задач — `waiting` остаётся (`paseo-tasks blocks` / `unblock`)." : "");
    ctx.store.tasks.createComment({ taskId: task.id, kind: "system", authorName, presetName: null, threadId: null, body: text });
    return { exitCode: 0, stdout: ctx.wantJson ? JSON.stringify({ task: (updated as { task: ApiTask }).task, wait: null }) : `${task.key}: ${text}` };
  }

  const at = parseWaitUntil(until!, now, tz);
  if (at === null) ctx.fail(`--wait-until: cannot read "${until}" (or there is no such date or time in zone ${tz}); use "2027-01-10 09:00", 10.01.2027, 2027-01-10, 24h, 14d, 30m or ISO with an offset (zone ${tz})`, "invalid_time");
  if (at! <= now) ctx.fail(`--wait-until: ${formatWaitTime(at!, tz)} has passed (now ${formatWaitTime(now, tz)}, zone ${tz})`, "invalid_time");
  if (!WAIT_FROM.includes(task.status)) {
    ctx.fail(`${task.key} is ${task.status}: a task waits until a time from ${WAIT_FROM.join(", ")} (On Hold waits for people, In Review for its check)`, "invalid_status");
  }
  const reason = ctx.flag("reason")?.trim() || null;
  labels.add(labelId);
  const updated = ctx.domain.updateTask({ taskId: task.id, ...(task.status !== "todo" ? { status: "todo" as const } : {}), labelIds: [...labels], authorName });
  if (!updated.ok) ctx.fail(updated.error.message, "update_failed");
  const row = { taskId: task.id, until: new Date(at!).toISOString(), reason, setBy: authorName };
  state.putWait(row);
  const line = waitLine(task.key, at!, tz, reason);
  ctx.store.tasks.createComment({ taskId: task.id, kind: "system", authorName, presetName: null, threadId: null, body: line });
  return {
    exitCode: 0,
    stdout: ctx.wantJson
      ? JSON.stringify({ task: (updated as { task: ApiTask }).task, wait: { until: row.until, reason, timeZone: tz, local: formatWaitTime(at!, tz) } })
      : `${task.key}: ${line}`,
  };
}

// ── MCP (server/bridge.ts) ──────────────────────────────────────────────

export const WAIT_MCP_UPDATE_PROPERTIES = {
  waitUntil: {
    type: "string",
    description:
      "Hold the task in Todo with label waiting until this time; the relay takes the label off then and the queue gives the task out. \"2027-01-10 09:00\" (zone of the relay chain of the task's project), \"10.01.2027\", \"24h\", \"14d\", or ISO with an offset. Empty string: take the wait off now. Not with other fields",
  },
  waitReason: {
    type: "string",
    description: "Why the task waits until waitUntil (goes to the task's comment)",
  },
} as const;

export function waitMcpArgs(tool: string, args: Record<string, unknown>): string[] {
  if (tool !== "tasks_update" || typeof args.waitUntil !== "string") return [];
  const argv = args.waitUntil === "" ? ["--no-wait"] : ["--wait-until", args.waitUntil];
  if (typeof args.waitReason === "string" && args.waitReason) argv.push("--reason", args.waitReason);
  return argv;
}
