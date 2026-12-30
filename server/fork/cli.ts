// Fork CLI commands (FORK.md). Connected from server/cli-runner.ts with one line.
import type { CliRunResult } from "../cli-runner";
import type { TasksApiStore } from "../domain";
import { resolveBoard } from "../relay/board";
import { choosePreset } from "../relay/choose";
import { readRelayConfig } from "../relay/config";
import { relayStatus, setRelayPaused } from "../relay/control";
import { buildQuotaSnapshot, quotaLine, quotaText, readQuotaFile, zerosubInstall } from "../relay/quota";
import { createRelayState, type EventType, type RelayEvent } from "../relay/state";
import { readZerosubFiles } from "../zerosub-usage";
import { archiveNow, planText, readArchivePlan } from "./archive";
import { mergeRunner, resultText } from "./merge-close";
import { RELAY_EVENT_TYPES, type RelayStatus } from "../../shared/relay-contract";
import { devicesText } from "./leases";

export const RELAY_HELP = `paseo-tasks relay status [--json]   state of the relay: работает / пауза / спит / нет квоты, agents at work,
                                    «Устройства и браузеры»: who holds each lease of agent-lease, how long is left, the queue
paseo-tasks relay pause  [--json]   no new launches; agents at work finish their turn
paseo-tasks relay resume [--json]   launches start again
paseo-tasks relay event --type duty|improve|note --text "…" [--task KEY] [--json]
                                    add a row to the event feed (relay_events) — the factory engineer's duty and review runs
paseo-tasks relay events [--since 24h|30m|2d|<ISO>] [--type T] [--project P] [--limit N] [--json]
                                    read the event feed, newest first (default: last 24h, 200 rows)
paseo-tasks relay quota [--json|--line]
                                    every provider's quota: ZeroSub's accounts (Claude, Codex; API keys' spend and credit),
                                    other providers (GLM) from the relay's last pass (PLG-81). --line: one line for reports
paseo-tasks relay preset --task KEY [--json]
                                    the executor preset of the task's project by relay.json (presets.byProject) —
                                    for an agent started outside the relay, e.g. on the owner's answer (PLG-39)
paseo-tasks relay archive [--now] [--json]
                                    the archive's last list (relay.json \`archive\`, PLG-159): closed tasks to hide with their
                                    workspaces and agents, what stays and why; --now runs a pass first (dry-run only lists)
paseo-tasks relay merge --task KEY [--check] [--no-wait] [--json]
                                    «влить и закрыть» (PLG-161): a task with the label \`code\` and a worktree — its branch merged
                                    locally into the base (no force, no push), the project's tests, Done, workspaces archived;
                                    a conflict or red tests: a comment and the task back to its executor (Todo).
                                    --check: only whether it can; waits up to 4 min, --no-wait: only starts`;

// Types an agent may write. The relay's own types (launch, verdict, …) are written only by the relay.
const AGENT_EVENT_TYPES = new Set<EventType>(["duty", "improve", "note"]);
const ALL_EVENT_TYPES = new Set<string>(RELAY_EVENT_TYPES);

type Flag = (name: string) => string | undefined;

// Why each task waits (PLG-101): the queue's tasks under «В очереди», then Todo the queue does not take now.
export function waitsText(waits: NonNullable<RelayStatus["waits"]>): string[] {
  const row = (w: (typeof waits)[number]) => `  ${w.key}${w.kind === "reviewer" ? " (проверка)" : ""} — ${w.reason}`;
  const queued = waits.filter((w) => w.queued);
  const out = waits.filter((w) => !w.queued);
  return [...queued.map(row), ...(out.length > 0 ? [`Ждут вне очереди: ${out.length}`, ...out.map(row)] : [])];
}

function formatStatus(status: RelayStatus): string {
  const lines = [`Эстафета: ${status.label}`, `Работает агентов: ${status.working}`, `В очереди: ${status.queued}`];
  lines.push(...waitsText(status.waits ?? []));
  if (status.paused) {
    lines.push(status.source === "file" ? "Пауза из relay.json (paused: true)" : `Пауза: ${status.pausedBy ?? "?"}, ${status.pausedAt ?? "?"}`);
  }
  if (status.detail) lines.push(status.detail);
  if (status.at) lines.push(`Последний проход: ${status.at}`);
  lines.push(...devicesText(status.devices ?? null));
  return lines.join("\n");
}

// "24h", "30m", "2d" → ISO time that long ago; an ISO string is taken as is.
export function parseSince(value: string, now: number = Date.now()): string | null {
  const match = /^(\d+)\s*([mhd])$/.exec(value.trim());
  if (match) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
    return new Date(now - Number(match[1]) * unit).toISOString();
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function fail(message: string, exitCode = 2): CliRunResult {
  return { exitCode, stdout: "", stderr: `${message}\n${RELAY_HELP}` };
}

function feedChainId(store: TasksApiStore): string | null {
  const loaded = readRelayConfig(store.dataDir);
  if (loaded.status !== "ok") return null;
  return (loaded.config.chains.find((c) => c.enabled) ?? loaded.config.chains[0])?.id ?? null;
}

function addEvent(store: TasksApiStore, flag: Flag, wantJson: boolean, invokingThreadId: string | undefined): CliRunResult {
  const type = flag("type") as EventType | undefined;
  const text = flag("text")?.trim();
  if (!type || !AGENT_EVENT_TYPES.has(type)) return fail(`relay event: --type must be one of ${[...AGENT_EVENT_TYPES].join(", ")}`);
  if (!text) return fail("relay event: --text is required");
  const chainId = feedChainId(store);
  if (!chainId) return { exitCode: 1, stdout: "", stderr: "relay event: the relay is off or relay.json is broken, there is no feed to write to" };
  const key = flag("task")?.trim();
  let taskId: string | null = null;
  let taskKey: string | null = null;
  if (key) {
    const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
    if (!task) return { exitCode: 1, stdout: "", stderr: `relay event: no task ${key}` };
    taskId = task.id;
    taskKey = task.key;
  }
  const state = createRelayState(store.db);
  const actor = invokingThreadId ? `${type} (агент ${invokingThreadId})` : `${type} (CLI)`;
  state.addEvent({ chainId, taskId, taskKey, type, text, actor });
  const event = state.listEvents({ chainId, type, limit: 1 })[0];
  return { exitCode: 0, stdout: wantJson ? JSON.stringify(event) : `ok: ${event?.at ?? ""} ${type}${taskKey ? ` ${taskKey}` : ""}` };
}

function formatEvent(event: RelayEvent): string {
  return `${event.at.slice(0, 16).replace("T", " ")}  ${event.type.padEnd(8)} ${(event.taskKey ?? "-").padEnd(8)} ${event.text.replace(/\s+/g, " ")}${event.dryRun ? "  [dry-run]" : ""}`;
}

function listEvents(store: TasksApiStore, flag: Flag, wantJson: boolean): CliRunResult {
  const since = parseSince(flag("since") ?? "24h");
  if (!since) return fail(`relay events: --since must be like 24h, 30m, 2d or an ISO time`);
  const type = flag("type");
  if (type && !ALL_EVENT_TYPES.has(type)) return fail(`relay events: unknown --type ${type}`);
  const limitRaw = flag("limit");
  const limit = limitRaw === undefined ? 200 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) return fail("relay events: --limit must be 1..5000");
  const events = createRelayState(store.db).listEvents({ since, type: type as EventType | undefined, project: flag("project"), limit });
  if (wantJson) return { exitCode: 0, stdout: JSON.stringify(events) };
  return { exitCode: 0, stdout: events.length ? events.map(formatEvent).join("\n") : `нет событий с ${since}` };
}

// The executor preset the relay would start on this task (choose.ts, attempt 1). Exit 1: the relay
// is off, relay.json is broken, or the task's project is not on the relay's board.
function executorPreset(store: TasksApiStore, flag: Flag, wantJson: boolean): CliRunResult {
  const key = flag("task")?.trim();
  if (!key) return fail("relay preset: --task is required");
  const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
  if (!task) return { exitCode: 1, stdout: "", stderr: `relay preset: no task ${key}` };
  const loaded = readRelayConfig(store.dataDir);
  if (loaded.status !== "ok") return { exitCode: 1, stdout: "", stderr: loaded.status === "missing" ? "relay preset: the relay is off (no relay.json)" : `relay preset: ${loaded.error}` };
  const configured = loaded.config.chains.find((c) => c.enabled) ?? loaded.config.chains[0];
  if (!configured) return { exitCode: 1, stdout: "", stderr: "relay preset: relay.json has no board" };
  const { chain } = resolveBoard(store, configured);
  const prefix = task.key.split("-")[0]!.toUpperCase();
  const choice = choosePreset({ role: "executor", prefix, attempt: 1 }, { chain, presets: [] });
  if (typeof choice === "string") return { exitCode: 1, stdout: "", stderr: `relay preset: project ${prefix} is not on the relay's board` };
  return { exitCode: 0, stdout: wantJson ? JSON.stringify({ task: task.key, preset: choice.presetName, why: choice.why }) : choice.presetName };
}

// ZeroSub read now; providers outside it (GLM) as the relay last read them, with that time (PLG-81).
async function quota(store: TasksApiStore, flag: Flag, wantJson: boolean): Promise<CliRunResult> {
  const loaded = readRelayConfig(store.dataDir);
  const chain = loaded.status === "ok" ? (loaded.config.chains.find((c) => c.enabled) ?? loaded.config.chains[0]) : undefined;
  const tz = chain?.workHours?.timezone ?? "UTC";
  const [zerosub, last] = await Promise.all([readZerosubFiles(), readQuotaFile(store.dataDir)]);
  const snapshot = buildQuotaSnapshot({ now: Date.now(), zerosub, install: zerosubInstall(), others: last?.others ?? null, othersAt: last?.othersAt ?? null });
  if (wantJson) return { exitCode: 0, stdout: JSON.stringify(snapshot) };
  return { exitCode: 0, stdout: flag("line") !== undefined ? quotaLine(snapshot, tz) : quotaText(snapshot, tz) };
}

// The archive's list from its last pass; --now runs one in the plugin's process first.
async function archiveCli(store: TasksApiStore, flag: Flag, wantJson: boolean): Promise<CliRunResult> {
  if (flag("now") !== undefined) {
    const pass = archiveNow();
    if (!pass) return { exitCode: 1, stdout: "", stderr: "relay archive --now: the archive runs in the plugin's process; it is not started here" };
    const result = await pass;
    if (result.status === "invalid") return { exitCode: 1, stdout: "", stderr: `relay archive: ${result.error}` };
    if (result.status === "off") return { exitCode: 1, stdout: "", stderr: "relay archive: the archive is off (no `archive` in relay.json, or mode off)" };
    if (result.status === "no-paseo") return { exitCode: 1, stdout: "", stderr: "relay archive: Paseo is not reachable yet" };
  }
  const plan = readArchivePlan(store.dataDir);
  if (!plan) return { exitCode: 1, stdout: "", stderr: "relay archive: no list yet — the archive is off or has not run (relay.json `archive`, a pass every 15 min)" };
  return { exitCode: 0, stdout: wantJson ? JSON.stringify(plan) : planText(plan) };
}

const MERGE_WAIT_MS = 240_000;

// «Влить и закрыть» (PLG-161) in the plugin's process: the same runner as the card's button.
async function mergeCli(store: TasksApiStore, flag: Flag, wantJson: boolean, invokingThreadId: string | undefined): Promise<CliRunResult> {
  const key = flag("task")?.trim();
  if (!key) return fail("relay merge: --task is required");
  const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
  if (!task) return { exitCode: 1, stdout: "", stderr: `relay merge: no task ${key}` };
  const runner = mergeRunner();
  if (!runner) return { exitCode: 1, stdout: "", stderr: "relay merge: it runs in the plugin's process; it is not started here" };
  if (flag("check") !== undefined) {
    const check = await runner.check(task.id);
    const text = check.state === "ready"
      ? `${task.key}: можно — ${check.merged ? `ветка ${check.branch} уже в ${check.base}, только Done и архив` : `ветка ${check.branch} → ${check.base}, тесты: ${check.tests}`}`
      : check.state === "running" ? `${task.key}: идёт (${check.step})` : `${task.key}: нельзя — ${check.reason}`;
    return { exitCode: check.state === "ready" ? 0 : 1, stdout: wantJson ? JSON.stringify(check) : text };
  }
  const by = invokingThreadId ? `агент ${invokingThreadId}, CLI` : "CLI";
  const started = runner.start(task.id, by);
  if (!started.started) return { exitCode: 1, stdout: "", stderr: `relay merge: ${started.error}` };
  const wait = flag("no-wait") !== undefined ? 0 : MERGE_WAIT_MS;
  const result = await Promise.race([started.done, new Promise<null>((r) => setTimeout(() => r(null), wait))]);
  if (!result) return { exitCode: 0, stdout: wantJson ? JSON.stringify({ started: true }) : `${task.key}: слияние идёт; итог — комментарием в задаче (paseo-tasks relay merge --task ${task.key} --check)` };
  return { exitCode: result.kind === "merged" ? 0 : 1, stdout: wantJson ? JSON.stringify(result) : resultText(result) };
}

export function runRelayCli(
  sub: string | undefined,
  wantJson: boolean,
  invokingThreadId: string | undefined,
  store: TasksApiStore,
  flag: Flag = () => undefined,
): CliRunResult | Promise<CliRunResult> {
  if (sub === "quota") return quota(store, flag, wantJson);
  if (sub === "event") return addEvent(store, flag, wantJson, invokingThreadId);
  if (sub === "events") return listEvents(store, flag, wantJson);
  if (sub === "preset") return executorPreset(store, flag, wantJson);
  if (sub === "archive") return archiveCli(store, flag, wantJson);
  if (sub === "merge") return mergeCli(store, flag, wantJson, invokingThreadId);
  const by = invokingThreadId ? `агент ${invokingThreadId}` : "владелец, CLI";
  let status: RelayStatus;
  if (sub === "status") status = relayStatus(store);
  else if (sub === "pause") status = setRelayPaused(store, true, by);
  else if (sub === "resume") status = setRelayPaused(store, false, by);
  else return { exitCode: sub ? 2 : 0, stdout: sub ? "" : RELAY_HELP, stderr: sub ? `unknown relay command "${sub}"\n${RELAY_HELP}` : undefined };
  if ((sub === "pause" || sub === "resume") && (status.state === "off" || status.state === "error")) {
    return { exitCode: 1, stdout: wantJson ? JSON.stringify(status) : "", stderr: `relay is ${status.label}: ${status.detail ?? ""}`.trim() };
  }
  return { exitCode: 0, stdout: wantJson ? JSON.stringify(status) : formatStatus(status) };
}
