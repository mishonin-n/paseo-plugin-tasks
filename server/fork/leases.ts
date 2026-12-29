// Leases of shared resources in the relay (PLG-199, epic PLG-169 item 3; FORK.md «Leases of shared resources»).
//
// The lease layer is the factory's own command `agent-lease` (PLG-197: pueue is the queue, SQLite
// `~/.local/state/agent-leases/leases.db` the holder, the term and the journal). The plugin only reads that
// base, and releases the leases of an agent that is gone through the same command:
// - «Устройства и браузеры» — every resource, who holds it (task and agent), how long is left, the queue:
//   `paseo-tasks relay status`, the relay's event feed window and the board card of the task (`readDevices`);
// - the journal of the base (`events`) goes into the relay's feed as events of type `lease` (`startLeaseWatch`);
// - a task whose agent waits for a resource in the queue is not silent: upstream's silence sweep leaves it
//   out (no nudge, no Stopped), the task gets `tasks.quiet_reason = 'lease-wait'` and the feed «ждёт
//   телефон (держит KEY)» (`guardLeaseWait`);
// - `agent.closed` / `agent.archived` of an agent with open leases releases them at once (`releaseAgent`), and
//   the watch's pass releases those of agents found closed or archived later (closed while the daemon was down).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Device, DeviceLease } from "../../shared/relay-contract";
import type { TasksApiStore } from "../domain";
import { readRelayConfig } from "../relay/config";
import type { RelayState } from "../relay/state";

type PaseoApi = PluginHandlerContext["paseo"];

export const LEASE_WAIT = "lease-wait";

// The words of `agent-lease` (EVENT_RU there), «отозвано владельцем» — only the owner revokes.
export const LEASE_EVENT_TEXT: Record<string, string> = {
  queued: "встал в очередь на",
  waiting: "ждёт в очереди",
  taken: "взял",
  renewed: "продлил",
  released: "отпустил",
  expired: "истекла аренда",
  revoked: "отозвано владельцем:",
  cancelled: "ушёл из очереди на",
  lost: "держатель пропал:",
  cleaned: "убрал после аренды",
  cleanup_failed: "не смог убрать после аренды",
};

const NOUNS: Record<string, string> = {
  phone: "телефон",
  "android-phone": "телефон",
  emulator: "эмулятор",
  "android-emu": "эмулятор",
  chrome: "браузер",
  browser: "браузер",
};

/** The resource in words: «телефон», «эмулятор», «браузер»; an unknown type — the resource's name. */
export function resourceNoun(type: string, name: string): string {
  return NOUNS[type] ?? (name.startsWith("android-phone") ? "телефон" : name);
}

/**
 * Where the lease base is: `AGENT_LEASE_DB`, else as `agent-lease` itself ($XDG_STATE_HOME or ~/.local/state).
 * null under vitest without `AGENT_LEASE_DB`: the plugin's tests never read the base of the machine.
 */
export function leaseDbPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.AGENT_LEASE_DB) return env.AGENT_LEASE_DB;
  if (env.VITEST) return null;
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agent-leases", "leases.db");
}

type ResourceRow = { name: string; type: string; parallel: number };
type LeaseRow = {
  id: number;
  resource: string;
  holder_key: string;
  agent_id: string;
  role: string;
  label: string;
  state: string;
  created_at: number;
  started_at: number | null;
  expires_at: number | null;
};
export type LeaseEventRow = {
  id: number;
  ts: number;
  lease_id: number | null;
  resource: string;
  event: string;
  holder_key: string;
  agent_id: string;
  role: string;
  label: string;
  detail: string;
};

// Opened for each read and closed at once: the base may be recreated by `agent-lease`, it is small.
function withBase<T>(path: string | null, read: (db: DatabaseSync) => T): T | null {
  if (!path || !existsSync(path)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000");
    return read(db);
  } catch (error) {
    console.warn(`Tasks leases: ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    db?.close();
  }
}

const iso = (sec: number) => new Date(sec * 1000).toISOString();

function leaseView(row: LeaseRow, now: number, position: number | null): DeviceLease {
  const active = row.state === "active";
  return {
    leaseId: row.id,
    holderKey: row.holder_key,
    agentId: row.agent_id,
    role: row.role,
    label: row.label,
    since: iso(active && row.started_at ? row.started_at : row.created_at),
    expiresAt: active && row.expires_at ? iso(row.expires_at) : null,
    leftSec: active && row.expires_at ? Math.max(0, Math.round(row.expires_at - now / 1000)) : null,
    position,
  };
}

/** «Устройства и браузеры»: every resource, its holders and its queue in pueue's order. null — no base. */
export function readDevices(path: string | null, now: number = Date.now()): Device[] | null {
  return withBase(path, (db) => {
    const resources = db.prepare("SELECT name, type, parallel FROM resources ORDER BY name").all() as ResourceRow[];
    const leases = db
      .prepare("SELECT * FROM leases WHERE state IN ('queued', 'active') ORDER BY pueue_id IS NULL, pueue_id, id")
      .all() as LeaseRow[];
    return resources.map((r) => {
      const mine = leases.filter((l) => l.resource === r.name);
      const queued = mine.filter((l) => l.state === "queued");
      return {
        resource: r.name,
        type: r.type,
        noun: resourceNoun(r.type, r.name),
        parallel: Number(r.parallel),
        holders: mine.filter((l) => l.state === "active").map((l) => leaseView(l, now, null)),
        queue: queued.map((l, i) => leaseView(l, now, i + 1)),
      };
    });
  });
}

/** The journal of the base after `afterId`, oldest first. */
export function readLeaseEvents(path: string | null, afterId: number, limit = 500): { events: LeaseEventRow[]; maxId: number } | null {
  return withBase(path, (db) => {
    const maxId = Number((db.prepare("SELECT coalesce(max(id), 0) AS id FROM events").get() as { id: number }).id);
    const events = db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?").all(afterId, limit) as LeaseEventRow[];
    return { events, maxId };
  });
}

/** Open leases (queued or active) of one agent. */
export function openLeasesOfAgent(path: string | null, agentId: string): LeaseRow[] {
  if (!agentId) return [];
  return withBase(path, (db) => db.prepare("SELECT * FROM leases WHERE agent_id = ? AND state IN ('queued', 'active') ORDER BY id").all(agentId) as LeaseRow[]) ?? [];
}

function openAgentIds(path: string | null): string[] {
  return withBase(path, (db) => (db.prepare("SELECT DISTINCT agent_id FROM leases WHERE agent_id != '' AND state IN ('queued', 'active')").all() as { agent_id: string }[]).map((r) => r.agent_id)) ?? [];
}

/** «12 мин», «40 с» — as `agent-lease`. */
export function leftText(sec: number | null): string {
  if (sec === null) return "—";
  const s = Math.max(0, sec);
  return s >= 90 ? `${Math.round(s / 60)} мин` : `${Math.round(s)} с`;
}

const who = (l: DeviceLease) => l.label + (l.role ? ` (${l.role})` : "");

/** The holders of a resource in a few words: «PLG-7 · 1a2b3c4d (Dev)», «держателя нет». */
export function holdersText(device: Device): string {
  return device.holders.length > 0 ? device.holders.map(who).join(", ") : "держателя нет";
}

/** The section of `paseo-tasks relay status`. */
export function devicesText(devices: Device[] | null): string[] {
  if (devices === null) return [];
  const lines = ["Устройства и браузеры:"];
  if (devices.length === 0) lines.push("  ресурсов нет (agent-lease setup)");
  for (const d of devices) {
    const busy = d.holders.length === 0 && d.queue.length === 0 ? " — свободен" : "";
    lines.push(`  ${d.resource} (${d.noun})${busy}`);
    for (const h of d.holders) lines.push(`    держит ${who(h)}, осталось ${leftText(h.leftSec)}`);
    for (const q of d.queue) lines.push(`    ждёт ${q.position}. ${who(q)}`);
  }
  return lines;
}

const TASK_KEY = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
export const isTaskKey = (key: string) => TASK_KEY.test(key);

/** One row of the relay's feed for one row of the lease journal. */
export function leaseEventText(e: LeaseEventRow, noun: string): string {
  const verb = LEASE_EVENT_TEXT[e.event] ?? e.event;
  const holder = e.label + (e.role ? ` (${e.role})` : "");
  return `${holder}: ${verb} ${noun} ${e.resource}${e.detail ? ` — ${e.detail}` : ""}`;
}

/** What a task's agents wait for in the queue: by task key (upper case), the first queued lease. */
export function leaseWaits(devices: Device[] | null): Map<string, { device: Device; lease: DeviceLease }> {
  const waits = new Map<string, { device: Device; lease: DeviceLease }>();
  for (const device of devices ?? []) {
    for (const lease of device.queue) {
      const key = lease.holderKey.toUpperCase();
      if (isTaskKey(key) && !waits.has(key)) waits.set(key, { device, lease });
    }
  }
  return waits;
}

/** «ждёт телефон android-phone-R5 (держит PLG-7)» — the reason in the feed. */
export function waitText(wait: { device: Device; lease: DeviceLease }): string {
  const holders = wait.device.holders.map((h) => h.holderKey);
  return `ждёт ${wait.device.noun} ${wait.device.resource} (${holders.length > 0 ? `держит ${[...new Set(holders)].join(", ")}` : "держателя нет"}), место ${wait.lease.position}`;
}

function feedChainId(store: TasksApiStore): string | null {
  const loaded = readRelayConfig(store.dataDir);
  if (loaded.status !== "ok") return null;
  return (loaded.config.chains.find((c) => c.enabled) ?? loaded.config.chains[0])?.id ?? null;
}

function taskOf(store: TasksApiStore, key: string): { id: string; key: string; status: string } | null {
  if (!isTaskKey(key)) return null;
  const task = store.tasks.getTaskByKey(key.toUpperCase());
  return task ? { id: task.id, key: task.key, status: task.status } : null;
}

/**
 * `tasks.quiet_reason`: 'lease-wait' on a task In Progress whose agent waits in a lease queue, cleared on the
 * rest. Returns the task ids that wait now.
 */
export function syncQuietReasons(store: TasksApiStore, devices: Device[] | null): Set<string> {
  const waiting = new Set<string>();
  for (const key of leaseWaits(devices).keys()) {
    const task = taskOf(store, key);
    if (task && task.status === "in_progress") waiting.add(task.id);
  }
  const marked = store.db.prepare<[string], { id: string }>("SELECT id FROM tasks WHERE quiet_reason = ?").all(LEASE_WAIT).map((r) => r.id);
  for (const id of marked) if (!waiting.has(id)) store.db.prepare<[string]>("UPDATE tasks SET quiet_reason = NULL WHERE id = ?").run(id);
  for (const id of waiting) if (!marked.includes(id)) store.db.prepare<[string, string]>("UPDATE tasks SET quiet_reason = ? WHERE id = ?").run(LEASE_WAIT, id);
  return waiting;
}

/** The quiet reason of a task (PLG-199): 'lease-wait' or null. */
export function quietReasonOf(store: TasksApiStore, taskId: string): string | null {
  return store.db.prepare<[string], { quiet_reason: string | null }>("SELECT quiet_reason FROM tasks WHERE id = ?").get(taskId)?.quiet_reason ?? null;
}

export interface LeaseDeps {
  store: TasksApiStore;
  state: RelayState;
  log: (message: string) => void;
  // The lease base; undefined — `leaseDbPath()`.
  path?: string | null;
  now?: () => number;
}

type Tasks = TasksApiStore["tasks"];

/**
 * Upstream's silence sweep (`sweepStoppedTasks`) leaves out a task whose agent waits in a lease queue: no nudge,
 * no Stopped (a Stopped one is cleared). Wraps `store.tasks.listStoppableTasks`; returns the unwrap.
 */
export function guardLeaseWait(deps: LeaseDeps): () => void {
  const path = deps.path === undefined ? leaseDbPath() : deps.path;
  const tasks = deps.store.tasks as { listStoppableTasks: Tasks["listStoppableTasks"] };
  const original = tasks.listStoppableTasks;
  const list = function leaseGuardedListStoppableTasks(this: unknown): ReturnType<Tasks["listStoppableTasks"]> {
    const candidates = original.call(this ?? deps.store.tasks);
    if (!path || candidates.length === 0) return candidates;
    try {
      const devices = readDevices(path, deps.now?.() ?? Date.now());
      if (devices === null) return candidates;
      const waiting = syncQuietReasons(deps.store, devices);
      if (waiting.size === 0) return candidates;
      const waits = leaseWaits(devices);
      return candidates.filter((task) => {
        if (!waiting.has(task.taskId)) return true;
        if (task.stoppedSince !== null) deps.store.tasks.setTaskStoppedSince(task.taskId, null);
        const key = deps.store.tasks.getTask(task.taskId)?.key;
        const wait = key ? waits.get(key.toUpperCase()) : undefined;
        if (key && wait && deps.state.once(`lease-wait:${task.taskId}:${wait.lease.leaseId}`)) {
          const text = `${key}: ${waitText(wait)} — агент в очереди аренды, это не тишина: без толчка и Stopped (quiet_reason = ${LEASE_WAIT}).`;
          const chainId = feedChainId(deps.store);
          if (chainId) deps.state.addEvent({ chainId, taskId: task.taskId, taskKey: key, type: "lease", text });
          deps.log(text);
        }
        return false;
      });
    } catch (error) {
      console.warn("Tasks leases: silence sweep:", error);
      return candidates;
    }
  };
  tasks.listStoppableTasks = list;
  return () => {
    if (tasks.listStoppableTasks === list) tasks.listStoppableTasks = original;
  };
}

export type ReleaseLease = (lease: { id: number; holderKey: string; agentId: string }, path: string) => Promise<void>;

/** `agent-lease`: AGENT_LEASE_BIN, else ~/.local/bin/agent-lease, else from PATH. */
export function agentLeaseBin(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_LEASE_BIN) return env.AGENT_LEASE_BIN;
  const local = join(homedir(), ".local", "bin", "agent-lease");
  return existsSync(local) ? local : "agent-lease";
}

/**
 * `agent-lease release --id N` as the lease's own holder (PASEO_AGENT_ID of the agent, PASEO_TASK_KEY of its task):
 * the plugin never writes the base itself, and `agent-lease` takes the queued one out of pueue.
 */
export const releaseWithCli: ReleaseLease = (lease, path) => {
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_LEASE_DB: path, PASEO_AGENT_ID: lease.agentId };
  delete env.BB_TASK_KEY;
  delete env.BB_THREAD_ID;
  delete env.AGENT_LEASE_ROLE;
  if (isTaskKey(lease.holderKey)) env.PASEO_TASK_KEY = lease.holderKey;
  else delete env.PASEO_TASK_KEY;
  return new Promise((resolve, reject) => {
    execFile(agentLeaseBin(), ["--json", "release", "--id", String(lease.id)], { env, timeout: 30_000 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`agent-lease release --id ${lease.id}: ${String(stderr || error.message).trim().slice(0, 300)}`));
      else resolve();
    });
  });
};

export interface LeaseWatchDeps extends LeaseDeps {
  getPaseo: () => PaseoApi | null;
  release?: ReleaseLease;
  intervalMs?: number;
}

export interface LeaseWatch {
  // One look: the journal into the feed, quiet reasons, leases of agents gone. Resolves when done.
  poll(): Promise<void>;
  // Releases every open lease of the agent, then looks; returns their ids.
  releaseAgent(agentId: string, why: string): Promise<number[]>;
  stop(): void;
}

const CURSOR_TABLE = `CREATE TABLE IF NOT EXISTS relay_lease_feed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_event_id INTEGER NOT NULL
)`;

/** The watch of the lease base: started by `startRelay`, polls every `intervalMs` (30 s). Off without a base path. */
export function startLeaseWatch(deps: LeaseWatchDeps): LeaseWatch {
  const path = deps.path === undefined ? leaseDbPath() : deps.path;
  const release = deps.release ?? releaseWithCli;
  const now = deps.now ?? Date.now;
  const db = deps.store.db;
  db.exec(CURSOR_TABLE);
  const releasing = new Set<number>();
  let stopped = false;
  let running: Promise<void> = Promise.resolve();

  const cursor = (): number | null => db.prepare<[], { last_event_id: number }>("SELECT last_event_id FROM relay_lease_feed WHERE id = 1").get()?.last_event_id ?? null;
  const setCursor = (id: number) => db.prepare<[number]>("INSERT INTO relay_lease_feed (id, last_event_id) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_event_id = excluded.last_event_id").run(id);

  const feed = (taskKey: string | null, text: string, chainId: string | null) => {
    const task = taskKey ? taskOf(deps.store, taskKey) : null;
    if (chainId) deps.state.addEvent({ chainId, taskId: task?.id ?? null, taskKey: task?.key ?? null, type: "lease", text });
  };

  // The journal of the base into the feed. The first look starts at the end of the journal (no history flood);
  // a base made anew (its ids below the cursor) is read from its start.
  const importEvents = (devices: Device[] | null) => {
    let after = cursor();
    const head = readLeaseEvents(path, after ?? 0, 1);
    if (!head) return;
    if (after === null || head.maxId < after) {
      after = after === null ? head.maxId : 0;
      setCursor(after);
      if (head.maxId === after) return;
    }
    const chainId = feedChainId(deps.store);
    const nouns = new Map((devices ?? []).map((d) => [d.resource, d.noun]));
    for (;;) {
      const page = readLeaseEvents(path, after, 500);
      if (!page || page.events.length === 0) return;
      for (const e of page.events) {
        feed(e.holder_key, leaseEventText(e, nouns.get(e.resource) ?? resourceNoun("", e.resource)), chainId);
        after = e.id;
      }
      setCursor(after);
    }
  };

  const releaseAgent = async (agentId: string, why: string): Promise<number[]> => {
    if (!path || !agentId) return [];
    const done: number[] = [];
    const chainId = feedChainId(deps.store);
    for (const lease of openLeasesOfAgent(path, agentId)) {
      if (releasing.has(lease.id)) continue;
      releasing.add(lease.id);
      try {
        await release({ id: lease.id, holderKey: lease.holder_key, agentId }, path);
        done.push(lease.id);
        const text = `${lease.label}: аренда #${lease.id} ${lease.resource} снята — ${why}${lease.state === "queued" ? " (был в очереди)" : ""}.`;
        feed(lease.holder_key, text, chainId);
        deps.log(text);
      } catch (error) {
        const text = `${lease.label}: аренду #${lease.id} ${lease.resource} снять не удалось (${why}): ${error instanceof Error ? error.message : String(error)}`;
        if (chainId) deps.state.addEvent({ chainId, taskId: taskOf(deps.store, lease.holder_key)?.id ?? null, taskKey: taskOf(deps.store, lease.holder_key)?.key ?? null, type: "error", text });
        deps.log(text);
      } finally {
        releasing.delete(lease.id);
      }
    }
    return done;
  };

  // Agents closed or archived without the event reaching the plugin (the daemon was down): asked one by one.
  const releaseGone = async () => {
    const paseo = deps.getPaseo();
    if (!paseo) return;
    for (const agentId of openAgentIds(path)) {
      let agent: { status?: string; archivedAt?: string | null } | undefined;
      try {
        agent = (await paseo.agents.ref(agentId).refresh())?.agent as typeof agent;
      } catch {
        continue; // unknown here: not ours to judge
      }
      if (!agent) continue;
      if (agent.archivedAt) await releaseAgent(agentId, "агент архивирован");
      else if (agent.status === "closed") await releaseAgent(agentId, "агент завершился");
    }
  };

  const once = async () => {
    if (stopped || !path) return;
    const devices = readDevices(path, now());
    if (devices === null) return;
    importEvents(devices);
    syncQuietReasons(deps.store, devices);
    await releaseGone();
    // What the releases above wrote to the journal goes to the feed at once.
    importEvents(devices);
  };

  const poll = (): Promise<void> => {
    running = running.then(once).catch((error) => console.warn("Tasks leases: poll failed:", error));
    return running;
  };

  const timer = path ? setInterval(() => void poll(), deps.intervalMs ?? 30_000) : null;
  if (path) setTimeout(() => void poll(), 0);
  return {
    poll,
    // Then one look: the releases' journal and quiet reasons at once, and agents gone since the last look.
    releaseAgent: async (agentId, why) => {
      const ids = await releaseAgent(agentId, why);
      await poll();
      return ids;
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}
