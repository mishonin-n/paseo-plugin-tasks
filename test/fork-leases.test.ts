// Fork tests (FORK.md «Leases of shared resources»): leases of `agent-lease` in the relay (PLG-199, epic PLG-169 п. 3).
// The plugin reads the lease base (a copy of its schema below, made by `agent-lease` itself on the machine) and
// releases the leases of an agent that is gone through `agent-lease release` — with the installed command when
// there is one (its pueue replaced by `true`), else with a recording stand-in.
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskLeaseLines } from "../client/lease-logic";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, NUDGE_MESSAGE, sweepStoppedTasks, type TasksApiStore, type TasksDomain } from "../server/domain";
import { devicesText, LEASE_EVENT_TEXT, leaseDbPath, leaseEventText, leaseWaits, quietReasonOf, readDevices, releaseWithCli, type ReleaseLease } from "../server/fork/leases";
import { startRelay, type RelayHandle } from "../server/relay";
import { openTasksDatabase } from "../server/sqlite";

// As SCHEMA in factory board/scripts/agent-lease.py (PLG-197).
const LEASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS resources (
  name TEXT PRIMARY KEY, type TEXT NOT NULL, pgroup TEXT NOT NULL, parallel INTEGER NOT NULL DEFAULT 1,
  default_minutes REAL NOT NULL DEFAULT 15, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS leases (
  id INTEGER PRIMARY KEY AUTOINCREMENT, resource TEXT NOT NULL, holder_key TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '', label TEXT NOT NULL, state TEXT NOT NULL,
  minutes REAL NOT NULL, pueue_id INTEGER, hold_pid INTEGER, created_at REAL NOT NULL, started_at REAL,
  expires_at REAL, ended_at REAL, end_reason TEXT, waiting_logged INTEGER NOT NULL DEFAULT 0,
  seen INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS leases_open ON leases(resource, state);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, lease_id INTEGER, resource TEXT NOT NULL,
  event TEXT NOT NULL, holder_key TEXT NOT NULL DEFAULT '', agent_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '');
`;

const INSTALLED = [process.env.AGENT_LEASE_BIN, join(homedir(), ".local", "bin", "agent-lease"), "/mnt/d/Source/factory/board/scripts/agent-lease.py"].find(
  (p): p is string => Boolean(p && existsSync(p)),
);

function leaseBase(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(LEASE_SCHEMA);
  const now = Date.now() / 1000;
  const resource = (name: string, type: string, parallel = 1) =>
    db.prepare("INSERT INTO resources (name, type, pgroup, parallel, default_minutes, created_at, updated_at) VALUES (?, ?, ?, ?, 15, ?, ?)").run(name, type, name, parallel, now, now);
  let pueueId = 0;
  const lease = (o: { resource: string; key: string; agent?: string; role?: string; state: "queued" | "active"; leftMin?: number; agoMin?: number }) => {
    const agent = o.agent ?? "";
    const label = agent ? `${o.key} · ${agent.slice(0, 8)}` : o.key;
    const created = now - (o.agoMin ?? 1) * 60;
    pueueId += 1;
    const r = db
      .prepare("INSERT INTO leases (resource, holder_key, agent_id, role, label, state, minutes, pueue_id, created_at, started_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 15, ?, ?, ?, ?)")
      .run(o.resource, o.key, agent, o.role ?? "", label, o.state, pueueId, created, o.state === "active" ? created : null, o.state === "active" ? now + (o.leftMin ?? 10) * 60 : null);
    return Number(r.lastInsertRowid);
  };
  const event = (leaseId: number, event: string, detail = "") => {
    const row = db.prepare("SELECT * FROM leases WHERE id = ?").get(leaseId) as { resource: string; holder_key: string; agent_id: string; role: string; label: string };
    db.prepare("INSERT INTO events (ts, lease_id, resource, event, holder_key, agent_id, role, label, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      Date.now() / 1000, leaseId, row.resource, event, row.holder_key, row.agent_id, row.role, row.label, detail,
    );
  };
  const setState = (leaseId: number, state: string) => db.prepare("UPDATE leases SET state = ?, started_at = coalesce(started_at, ?), expires_at = coalesce(expires_at, ?) WHERE id = ?").run(state, now, now + 600, leaseId);
  const stateOf = (leaseId: number) => (db.prepare("SELECT state FROM leases WHERE id = ?").get(leaseId) as { state: string }).state;
  // `now` of the base in ms: the time its leases are counted from, for `readDevices(path, base.nowMs)` (PLG-219).
  return { db, resource, lease, event, setState, stateOf, nowMs: now * 1000 };
}

function fakePaseo() {
  const agents = new Map<string, { id: string; status: string; updatedAt: string; archivedAt: string | null; pendingPermissions: unknown[] }>();
  const sent: [string, string][] = [];
  const paseo = {
    agents: {
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (agents.has(id) ? { agent: agents.get(id) } : null),
        send: async (text: string) => void sent.push([id, text]),
      }),
    },
  };
  return { paseo, agents, sent };
}

function fakeServer() {
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const rpcs = new Map<string, (input: unknown) => unknown>();
  return {
    handle(contract: { name: string }, fn: (input: unknown) => unknown) {
      rpcs.set(contract.name, fn);
    },
    call: (name: string, input: unknown = {}) => rpcs.get(name)!(input),
    on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      return () => handlers.set(name, (handlers.get(name) ?? []).filter((h) => h !== handler));
    },
    async fire(name: string, event: unknown) {
      for (const handler of handlers.get(name) ?? []) await handler(event, {});
    },
  };
}

describe("PLG-199: leases of agent-lease in the relay", () => {
  let dir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let base: ReturnType<typeof leaseBase>;
  let basePath: string;
  let relay: RelayHandle | null;
  let fake: ReturnType<typeof fakePaseo>;
  let server: ReturnType<typeof fakeServer>;
  let released: { id: number; holderKey: string; agentId: string }[];
  const saved = { db: process.env.AGENT_LEASE_DB, home: process.env.PASEO_HOME, pueue: process.env.AGENT_LEASE_PUEUE, bin: process.env.AGENT_LEASE_BIN };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tasks-leases-"));
    process.env.PASEO_HOME = dir;
    basePath = join(dir, "leases.db");
    process.env.AGENT_LEASE_DB = basePath;
    base = leaseBase(basePath);
    base.resource("android-emu", "emulator");
    base.resource("android-phone-R5", "phone");
    base.resource("chrome-auterva", "chrome", 0);
    store = createApiStore(openTasksDatabase(join(dir, "tasks.db")), dir);
    domain = createDomainHandlers(store, () => null);
    fake = fakePaseo();
    server = fakeServer();
    released = [];
    relay = null;
  });

  afterEach(async () => {
    relay?.stop();
    for (const [name, value] of [["AGENT_LEASE_DB", saved.db], ["PASEO_HOME", saved.home], ["AGENT_LEASE_PUEUE", saved.pueue], ["AGENT_LEASE_BIN", saved.bin]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    base.db.close();
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const recordRelease: ReleaseLease = async (lease) => void released.push(lease);

  function board() {
    const project = domain.createProject({ name: "Factory", prefix: "PLG", color: "blue", linkedBbProjectId: "prj_demo" }).project;
    const make = (title: string) => {
      const created = domain.createTask({ projectId: project.id, title, status: "todo" });
      if (!created.ok) throw new Error("task");
      return created.task;
    };
    make("Home");
    domain.createPreset({ name: "Dev", providerId: "claude", modelId: "claude-opus-5-5", reasoningLevel: "high", permissionMode: "auto" });
    domain.createPreset({ name: "Handoff", providerId: "claude", modelId: "claude-opus-5-5", reasoningLevel: "high", permissionMode: "auto" });
    return { project, make };
  }

  async function writeConfig() {
    await writeFile(
      join(dir, "relay.json"),
      JSON.stringify({
        version: 1,
        notifyCommand: ["notify", "{taskKey}", "{message}"],
        chains: [{ id: "factory", mode: "live", concurrency: 0, projects: ["PLG"], homeTask: "PLG-1", handoff: { preset: "Handoff" }, executors: { PLG: { preset: "Dev" } } }],
      }),
    );
  }

  function start(release: ReleaseLease = recordRelease) {
    relay = startRelay(server as never, {
      store,
      domain,
      getPaseo: () => fake.paseo as never,
      intervalMs: 3_600_000,
      debounceMs: 3_600_000,
      runCommand: async () => {},
      log: () => {},
      archive: false,
      leases: { path: basePath, release, intervalMs: 3_600_000 },
    });
    return relay;
  }

  const leaseEvents = () => relay!.state.listEvents({ type: "lease" }).map((e) => ({ key: e.taskKey, text: e.text })).reverse();

  it("every event agent-lease writes reads in Russian in the feed — cleaned and cleanup_failed too (PLG-122, PLG-200)", () => {
    for (const ev of ["queued", "waiting", "taken", "renewed", "released", "expired", "revoked", "cancelled", "lost", "cleaned", "cleanup_failed"])
      expect(LEASE_EVENT_TEXT[ev], ev).toMatch(/[а-яё]/);
    const row = { event: "cleaned", label: "PLG-200 · агент", role: "", resource: "android-phone-X1", detail: "остановлено 2 приложения" };
    expect(leaseEventText(row as never, "телефон")).toBe("PLG-200 · агент: убрал после аренды телефон android-phone-X1 — остановлено 2 приложения");
    expect(leaseEventText({ ...row, event: "cleanup_failed", detail: "код 1" } as never, "телефон")).toContain("не смог убрать после аренды телефон android-phone-X1 — код 1");
  });

  it("the base path is agent-lease's own, and no base under vitest without AGENT_LEASE_DB", () => {
    expect(leaseDbPath({ AGENT_LEASE_DB: "/x/leases.db" })).toBe("/x/leases.db");
    expect(leaseDbPath({ XDG_STATE_HOME: "/s" })).toBe("/s/agent-leases/leases.db");
    expect(leaseDbPath({ VITEST: "true" })).toBeNull();
    expect(readDevices(join(dir, "none.db"))).toBeNull();
  });

  it("«Устройства и браузеры»: resource → task and agent, how long is left, the queue — in `relay status`, its JSON and the card's lines", async () => {
    board();
    await writeConfig();
    base.lease({ resource: "android-emu", key: "PLG-7", agent: "a7a7a7a7ffff", role: "Dev", state: "active", leftMin: 12 });
    base.lease({ resource: "android-emu", key: "PLG-12", agent: "c12c12c12fff", role: "Dev", state: "queued" });
    base.lease({ resource: "chrome-auterva", key: "владелец", state: "active", leftMin: 1 });

    // The base's own clock: its leases were written at `now` of the base, and between it and here the setup
    // (store, board, relay.json) takes a second and more under load — «осталось 60 с» went to 58 (PLG-219).
    const devices = readDevices(basePath, base.nowMs)!;
    const emu = devices.find((d) => d.resource === "android-emu")!;
    expect(emu.noun).toBe("эмулятор");
    expect(emu.holders.map((h) => [h.holderKey, h.agentId, h.role])).toEqual([["PLG-7", "a7a7a7a7ffff", "Dev"]]);
    expect(emu.holders[0]!.leftSec).toBe(12 * 60);
    expect(emu.queue.map((q) => [q.holderKey, q.position])).toEqual([["PLG-12", 1]]);
    expect(devicesText(devices)).toEqual([
      "Устройства и браузеры:",
      "  android-emu (эмулятор)",
      "    держит PLG-7 · a7a7a7a7 (Dev), осталось 12 мин",
      "    ждёт 1. PLG-12 · c12c12c1 (Dev)",
      "  android-phone-R5 (телефон) — свободен",
      "  chrome-auterva (браузер)",
      "    держит владелец, осталось 60 с",
    ]);

    const text = await runTasksCli(["relay", "status"], store, domain);
    expect(text.stdout).toContain("Устройства и браузеры:\n  android-emu (эмулятор)\n    держит PLG-7 · a7a7a7a7 (Dev), осталось 12 мин\n    ждёт 1. PLG-12 · c12c12c1 (Dev)");
    const json = JSON.parse((await runTasksCli(["relay", "status", "--json"], store, domain)).stdout);
    expect(json.devices.find((d: { resource: string }) => d.resource === "android-emu").queue[0].holderKey).toBe("PLG-12");

    // The task's card.
    expect(taskLeaseLines(devices, "PLG-7")).toEqual([{ text: "Держит эмулятор android-emu · осталось 12 мин", waiting: false }]);
    expect(taskLeaseLines(devices, "plg-12")).toEqual([{ text: "Ждёт эмулятор android-emu · место 1, держит PLG-7", waiting: true }]);
    expect(taskLeaseLines(devices, "PLG-99")).toEqual([]);

    // No base: no section.
    process.env.AGENT_LEASE_DB = join(dir, "none.db");
    expect((await runTasksCli(["relay", "status"], store, domain)).stdout).not.toContain("Устройства");
  });

  it("the lease journal goes into the relay's feed as events of type `lease`: taken, renewed, released, expired, revoked, waits in the queue", async () => {
    const { make } = board();
    make("Phone work"); // PLG-2
    await writeConfig();
    const before = base.lease({ resource: "android-emu", key: "PLG-2", agent: "old0old0", state: "active" });
    base.event(before, "taken", "до 10:00 (15 мин)");
    start();
    // A look of the watch (its timer, or an agent.closed): the first one reads the journal from its end, no history.
    await server.fire("agent.closed", { agent: { id: "nobody" } });
    expect(leaseEvents()).toEqual([]);

    const l = base.lease({ resource: "android-phone-R5", key: "PLG-2", agent: "d2d2d2d2eeee", role: "Dev", state: "queued" });
    base.event(l, "queued", "pueue #3, группа android-phone-R5");
    base.event(l, "waiting", "место 1, держит: PLG-7 · a7a7a7a7, осталось 12 мин");
    base.event(l, "taken", "до 18:28 (15 мин), ждал 4 мин");
    base.event(l, "renewed", "до 18:43 (+15 мин)");
    base.event(l, "released", "отпустил держатель");
    const e = base.lease({ resource: "android-emu", key: "PLG-2", agent: "d2d2d2d2eeee", state: "active" });
    base.event(e, "expired", "срок вышел без продления");
    const r = base.lease({ resource: "android-emu", key: "PLG-2", agent: "d2d2d2d2eeee", state: "active" });
    base.event(r, "revoked", "владелец забрал ресурс (отозвал владелец)");
    await server.fire("agent.closed", { agent: { id: "nobody" } });

    const rows = leaseEvents();
    expect(rows.every((row) => row.key === "PLG-2")).toBe(true);
    expect(rows.map((row) => row.text)).toEqual([
      "PLG-2 · d2d2d2d2 (Dev): встал в очередь на телефон android-phone-R5 — pueue #3, группа android-phone-R5",
      "PLG-2 · d2d2d2d2 (Dev): ждёт в очереди телефон android-phone-R5 — место 1, держит: PLG-7 · a7a7a7a7, осталось 12 мин",
      "PLG-2 · d2d2d2d2 (Dev): взял телефон android-phone-R5 — до 18:28 (15 мин), ждал 4 мин",
      "PLG-2 · d2d2d2d2 (Dev): продлил телефон android-phone-R5 — до 18:43 (+15 мин)",
      "PLG-2 · d2d2d2d2 (Dev): отпустил телефон android-phone-R5 — отпустил держатель",
      "PLG-2 · d2d2d2d2: истекла аренда эмулятор android-emu — срок вышел без продления",
      "PLG-2 · d2d2d2d2: отозвано владельцем: эмулятор android-emu — владелец забрал ресурс (отозвал владелец)",
    ]);
    // Read once: the next look adds nothing.
    await server.fire("agent.closed", { agent: { id: "nobody" } });
    expect(leaseEvents()).toHaveLength(7);
    // The feed's RPC and `relay events --type lease` show them.
    const page = (await server.call("tasks.relay_events", { period: "24h", type: "lease" })) as { events: { type: string }[] };
    expect(page.events).toHaveLength(7);
    const cli = await runTasksCli(["relay", "events", "--type", "lease"], store, domain);
    expect(cli.stdout).toContain("отозвано владельцем: эмулятор android-emu");
  });

  it("an agent waiting for a resource in the queue: the task is not silent — no nudge, no Stopped, quiet_reason lease-wait, «ждёт телефон (держит KEY)»; taken — silence as upstream", async () => {
    const { make } = board();
    await writeConfig();
    start();
    const task = make("Needs the phone"); // PLG-2
    const other = make("Holds the phone"); // PLG-3
    fake.agents.set("agent-w", { id: "agent-w", status: "idle", updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "agent-w", presetName: "Dev", title: "w", liveStatus: "idle" });
    domain.updateTask({ taskId: task.id, status: "in_progress", authorName: "You" });
    store.tasks.setTaskStoppedSince(task.id, new Date().toISOString()); // Stopped before it stood in the queue
    base.lease({ resource: "android-phone-R5", key: other.key, agent: "agent-h", state: "active" });
    const waiting = base.lease({ resource: "android-phone-R5", key: task.key, agent: "agent-w", state: "queued" });
    expect(leaseWaits(readDevices(basePath)).get(task.key)?.lease.leaseId).toBe(waiting);

    const later = Date.now() + 11 * 60_000;
    await sweepStoppedTasks(store, fake.paseo as never, later);
    await sweepStoppedTasks(store, fake.paseo as never, later + 60_000);
    expect(fake.sent.filter(([, t]) => t === NUDGE_MESSAGE)).toEqual([]);
    expect(store.tasks.getTaskStoppedSince(task.id)).toBeNull();
    const quiet = () => (store.db.prepare("SELECT quiet_reason FROM tasks WHERE id = ?").get(task.id) as { quiet_reason: string | null }).quiet_reason;
    expect(quiet()).toBe("lease-wait");
    expect(leaseEvents()).toEqual([
      { key: task.key, text: `${task.key}: ждёт телефон android-phone-R5 (держит ${other.key}), место 1 — агент в очереди аренды, это не тишина: без толчка и Stopped (quiet_reason = lease-wait).` },
    ]);

    // The relay's snapshot carries the reason (the decider keeps such an executor: «PLG-199» in relay-decide.test.ts).
    expect(quietReasonOf(store, task.id)).toBe("lease-wait");

    // Taken: the wait is over, the silence sweep is upstream's again.
    base.setState(waiting, "active");
    await sweepStoppedTasks(store, fake.paseo as never, later + 120_000);
    expect(fake.sent.filter(([, t]) => t === NUDGE_MESSAGE).map(([id]) => id)).toEqual(["agent-w"]);
    await server.fire("agent.closed", { agent: { id: "nobody" } }); // a look of the watch
    expect(quiet()).toBeNull();
  });

  it("agent.closed and agent.archived release the agent's leases at once — held and queued, the feed says why", async () => {
    const { make } = board();
    await writeConfig();
    start();
    const task = make("Emulator work"); // PLG-2
    const held = base.lease({ resource: "android-emu", key: task.key, agent: "agent-c", state: "active" });
    const queued = base.lease({ resource: "android-phone-R5", key: task.key, agent: "agent-c", state: "queued" });
    const otherAgents = base.lease({ resource: "chrome-auterva", key: task.key, agent: "agent-a", state: "active" });
    base.lease({ resource: "android-emu", key: "PLG-9", agent: "agent-x", state: "queued" });

    await server.fire("agent.closed", { agent: { id: "agent-c" } });
    expect(released).toEqual([
      { id: held, holderKey: task.key, agentId: "agent-c" },
      { id: queued, holderKey: task.key, agentId: "agent-c" },
    ]);
    await server.fire("agent.archived", { agent: { id: "agent-a" } });
    expect(released.map((r) => r.id)).toEqual([held, queued, otherAgents]);
    expect(leaseEvents().map((e) => e.text)).toEqual([
      `${task.key} · agent-c: аренда #${held} android-emu снята — агент завершился (agent.closed).`,
      `${task.key} · agent-c: аренда #${queued} android-phone-R5 снята — агент завершился (agent.closed) (был в очереди).`,
      `${task.key} · agent-a: аренда #${otherAgents} chrome-auterva снята — агент архивирован (agent.archived).`,
    ]);
    expect(leaseEvents().every((e) => e.key === task.key)).toBe(true);
  });

  it("an agent closed while the plugin did not hear it: the watch's look releases its leases; a live or unknown agent keeps them", async () => {
    board();
    await writeConfig();
    start();
    fake.agents.set("agent-gone", { id: "agent-gone", status: "closed", updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    fake.agents.set("agent-arch", { id: "agent-arch", status: "idle", updatedAt: new Date().toISOString(), archivedAt: new Date().toISOString(), pendingPermissions: [] });
    fake.agents.set("agent-live", { id: "agent-live", status: "running", updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    const gone = base.lease({ resource: "android-emu", key: "PLG-5", agent: "agent-gone", state: "active" });
    const arch = base.lease({ resource: "chrome-auterva", key: "PLG-6", agent: "agent-arch", state: "active" });
    base.lease({ resource: "android-phone-R5", key: "PLG-7", agent: "agent-live", state: "active" });
    base.lease({ resource: "android-emu", key: "PLG-8", agent: "agent-unknown", state: "queued" });
    await server.fire("agent.closed", { agent: { id: "nobody" } });
    expect(released.map((r) => r.id).sort()).toEqual([gone, arch].sort());
  });

  it.skipIf(!INSTALLED)("with the installed agent-lease: closed → the held lease is released, the queued one leaves the queue; another agent's lease stays", async () => {
    board();
    await writeConfig();
    process.env.AGENT_LEASE_BIN = INSTALLED;
    process.env.AGENT_LEASE_PUEUE = "/bin/true"; // `pueue remove` of the queued holder: nothing to remove here
    start(releaseWithCli);
    const held = base.lease({ resource: "android-emu", key: "PLG-2", agent: "agent-real", state: "active" });
    const queued = base.lease({ resource: "android-phone-R5", key: "PLG-2", agent: "agent-real", state: "queued" });
    const others = base.lease({ resource: "chrome-auterva", key: "PLG-3", agent: "agent-else", state: "active" });
    await server.fire("agent.closed", { agent: { id: "agent-real" } });
    expect([base.stateOf(held), base.stateOf(queued), base.stateOf(others)]).toEqual(["released", "cancelled", "active"]);
    // The journal of agent-lease itself reaches the feed too.
    const texts = leaseEvents().map((e) => e.text);
    expect(texts).toContain(`PLG-2 · agent-re: отпустил эмулятор android-emu — отпустил держатель`);
    expect(texts).toContain(`PLG-2 · agent-re: ушёл из очереди на телефон android-phone-R5 — ушёл из очереди`);
    expect(texts).toContain(`PLG-2 · agent-re: аренда #${held} android-emu снята — агент завершился (agent.closed).`);
  });
});
