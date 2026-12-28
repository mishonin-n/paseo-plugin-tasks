// Fork: a task waits until a time (PLG-35) — reading the time, `update --wait-until` / `--no-wait`,
// MCP tasks_update waitUntil. The relay's side is in relay-decide.test.ts and relay-flow.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTasksBridge } from "../server/bridge";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { formatWaitTime, parseWaitUntil, waitMcpArgs, waitTimeZone } from "../server/fork/wait-until";
import { createRelayState } from "../server/relay/state";
import { openTasksDatabase } from "../server/sqlite";

const NOW = Date.parse("2026-12-29T10:00:00.000Z");
const HOUR = 3_600_000;

describe("reading a wait time (PLG-35)", () => {
  it("wall time in the zone, Russian dates, a day's start, relative times and ISO with an offset", () => {
    const tz = "Asia/Almaty"; // UTC+5
    expect(parseWaitUntil("2027-01-10 09:00", NOW, tz)).toBe(Date.parse("2027-01-10T04:00:00.000Z"));
    expect(parseWaitUntil("2027-01-10T09:00", NOW, tz)).toBe(Date.parse("2027-01-10T04:00:00.000Z"));
    expect(parseWaitUntil("10.01.2027 09:00", NOW, tz)).toBe(Date.parse("2027-01-10T04:00:00.000Z"));
    expect(parseWaitUntil("10.01.2027", NOW, tz)).toBe(Date.parse("2027-01-09T19:00:00.000Z"));
    expect(parseWaitUntil("2027-01-10", NOW, tz)).toBe(Date.parse("2027-01-09T19:00:00.000Z"));
    expect(parseWaitUntil("24h", NOW, tz)).toBe(NOW + 24 * HOUR);
    expect(parseWaitUntil("+14d", NOW, tz)).toBe(NOW + 14 * 24 * HOUR);
    expect(parseWaitUntil("30m", NOW, tz)).toBe(NOW + 30 * 60_000);
    expect(parseWaitUntil("2027-01-10T09:00:00Z", NOW, tz)).toBe(Date.parse("2027-01-10T09:00:00.000Z"));
    expect(parseWaitUntil("2027-01-10T09:00:00+03:00", NOW, tz)).toBe(Date.parse("2027-01-10T06:00:00.000Z"));
    expect(formatWaitTime(Date.parse("2027-01-10T04:00:00.000Z"), tz)).toBe("10.01.2027 09:00");
  });

  it("a zone with summer time is read on the right side of the change", () => {
    expect(parseWaitUntil("2027-07-01 09:00", NOW, "Europe/Berlin")).toBe(Date.parse("2027-07-01T07:00:00.000Z"));
    expect(parseWaitUntil("2027-01-01 09:00", NOW, "Europe/Berlin")).toBe(Date.parse("2027-01-01T08:00:00.000Z"));
  });

  it("nonsense and dates that do not exist are not read", () => {
    for (const value of ["завтра", "2027-02-31", "31.02.2027", "2027-13-01 09:00", "2027-01-10 25:00", "", "10h30m", "2027-01-10T09:00:00"]) {
      expect(parseWaitUntil(value, NOW, "UTC"), value).toBeNull();
    }
  });

  it("MCP arguments become the CLI's flags", () => {
    expect(waitMcpArgs("tasks_update", { waitUntil: "14d", waitReason: "замер" })).toEqual(["--wait-until", "14d", "--reason", "замер"]);
    expect(waitMcpArgs("tasks_update", { waitUntil: "" })).toEqual(["--no-wait"]);
    expect(waitMcpArgs("tasks_update", { status: "todo" })).toEqual([]);
    expect(waitMcpArgs("tasks_list", { waitUntil: "14d" })).toEqual([]);
  });
});

describe("update --wait-until / --no-wait (PLG-35)", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-wait-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
  });

  afterEach(async () => {
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const cli = (...args: string[]) => runTasksCli(args, store, domain, { threadId: "agent-1" });
  const project = () => domain.createProject({ name: "PRO", prefix: "PRO", color: "blue", linkedBbProjectId: "prj_pro" }).project;
  const make = (projectId: string, status: "todo" | "backlog" | "in_progress" | "on_hold" | "in_review" = "backlog") => {
    const created = domain.createTask({ projectId, title: "Замер через 14 дней", status });
    if (!created.ok) throw new Error("task");
    return created.task;
  };
  const labelsOf = (taskId: string) => store.tasks.listLabelsForTask(taskId).map((l) => l.name);
  const comments = (taskId: string) => store.tasks.listComments(taskId).map((c) => c.body);
  const waits = () => createRelayState(store.db).listWaits();

  it("puts a Backlog task in Todo with `waiting`, keeps the time and says it in a comment", async () => {
    const pro = project();
    const task = make(pro.id);
    const result = await cli("update", task.key, "--wait-until", "2099-01-10 09:00", "--reason", "замер после выкладки", "--json");
    expect(result.exitCode).toBe(0);
    const body = JSON.parse(result.stdout);
    const tz = waitTimeZone(tempDir);
    expect(body.wait).toMatchObject({ reason: "замер после выкладки", timeZone: tz, local: "10.01.2099 09:00" });
    expect(store.tasks.getTask(task.id)?.status).toBe("todo");
    expect(labelsOf(task.id)).toEqual(["waiting"]);
    expect(waits()).toEqual([expect.objectContaining({ taskId: task.id, until: body.wait.until, reason: "замер после выкладки", setBy: "agent (agent-1)" })]);
    expect(Date.parse(body.wait.until)).toBe(parseWaitUntil("2099-01-10 09:00", Date.now(), tz));
    expect(comments(task.id).at(-1)).toBe(`Ждёт до 10.01.2099 09:00: замер после выкладки. Эстафета снимет \`waiting\` сама в срок; снять раньше — \`paseo-tasks update ${task.key} --no-wait\`.`);

    // A second call moves the time; the label is not doubled.
    expect((await cli("update", task.key, "--wait-until", "3d")).exitCode).toBe(0);
    expect(labelsOf(task.id)).toEqual(["waiting"]);
    expect(waits()).toHaveLength(1);
    expect(Date.parse(waits()[0]!.until) - Date.now()).toBeGreaterThan(3 * 24 * HOUR - 60_000);
  });

  it("from In Progress too (the executor stops to wait); keeps the task's other labels", async () => {
    const pro = project();
    const task = make(pro.id, "in_progress");
    const bug = store.tasks.createLabel({ projectId: pro.id, name: "bug", color: "red" });
    domain.updateTask({ taskId: task.id, labelIds: [bug.id], authorName: "cli" });
    expect((await cli("update", task.key, "--wait-until", "22h")).exitCode).toBe(0);
    expect(store.tasks.getTask(task.id)?.status).toBe("todo");
    expect(labelsOf(task.id).sort()).toEqual(["bug", "waiting"]);
  });

  it("refuses a time that has passed or cannot be read, On Hold and In Review, and other fields — without changes", async () => {
    const pro = project();
    const task = make(pro.id, "todo");
    const hold = make(pro.id, "on_hold");
    const review = make(pro.id, "in_review");
    const cases: [string[], string][] = [
      [["update", task.key, "--wait-until", "2020-01-01 09:00"], "has passed"],
      [["update", task.key, "--wait-until", "послезавтра"], "cannot read"],
      [["update", hold.key, "--wait-until", "1d"], "is on_hold"],
      [["update", review.key, "--wait-until", "1d"], "is in_review"],
      [["update", task.key, "--wait-until", "1d", "--status", "backlog"], "does not take --status"],
      [["update", task.key, "--wait-until", "1d", "--no-wait"], "use one of"],
    ];
    for (const [argv, error] of cases) {
      const result = await cli(...argv);
      expect(result.exitCode, argv.join(" ")).not.toBe(0);
      expect(result.stderr, argv.join(" ")).toContain(error);
    }
    expect(waits()).toEqual([]);
    for (const t of [task, hold, review]) expect(labelsOf(t.id)).toEqual([]);
    expect(store.tasks.getTask(task.id)?.status).toBe("todo");
  });

  it("--no-wait takes the wait and the label off, the status stays", async () => {
    const pro = project();
    const task = make(pro.id);
    await cli("update", task.key, "--wait-until", "2099-01-10 09:00");
    const result = await cli("update", task.key, "--no-wait");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${task.key}: Ожидание до 10.01.2099 09:00 снято раньше срока.`);
    expect(waits()).toEqual([]);
    expect(labelsOf(task.id)).toEqual([]);
    expect(store.tasks.getTask(task.id)?.status).toBe("todo");
  });

  it("MCP tasks_update waitUntil and waitReason; empty waitUntil takes the wait off", async () => {
    const pro = project();
    const task = make(pro.id);
    const bridge = await startTasksBridge(store, domain);
    const headers = { "content-type": "application/json", authorization: `Bearer ${bridge.token}`, "x-paseo-agent-id": "codex-1" };
    const rpc = async (method: string, params?: unknown) =>
      (await fetch(`${bridge.url}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json())).result;
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await rpc("tools/call", { name, arguments: args });
      return { isError: result.isError === true, text: result.content[0].text as string };
    };
    try {
      const tools = (await rpc("tools/list")).tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
      expect(Object.keys(tools.find((t) => t.name === "tasks_update")!.inputSchema.properties)).toEqual(expect.arrayContaining(["waitUntil", "waitReason"]));

      const set = await call("tasks_update", { key: task.key, waitUntil: "2099-01-10 09:00", waitReason: "прогрев" });
      expect(set.isError).toBe(false);
      expect(JSON.parse(set.text).wait).toMatchObject({ reason: "прогрев", local: "10.01.2099 09:00" });
      expect(waits()).toEqual([expect.objectContaining({ taskId: task.id, setBy: "agent (codex-1)" })]);
      expect(store.tasks.getTask(task.id)?.status).toBe("todo");

      const off = await call("tasks_update", { key: task.key, waitUntil: "" });
      expect(off.isError).toBe(false);
      expect(waits()).toEqual([]);
      expect(labelsOf(task.id)).toEqual([]);
    } finally {
      await bridge.close();
    }
  });
});
