// Fork: a task waits for other tasks (PLG-157, design §15, §20 п. 30–36) — `block`, `unblock`,
// `blocks`, MCP tasks_block/unblock/blocks, the settle after every change (`watchBlocks`), without the
// relay too. The relay's side (queue, continuation) is in relay-decide.test.ts and relay-flow.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { BLOCKS_MCP_TOOLS, blocksMcpArgv, blocksTable, boardBlocks, settleBlocks, watchBlocks } from "../server/fork/deps";
import { openTasksDatabase } from "../server/sqlite";
import { blockText, sinkBlocked } from "../client/block-logic";

describe("block / unblock / blocks (PLG-157)", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let unwatch: () => void;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-deps-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
    // As startRelay does, with no relay.json in the data folder: the relay is off (§20 п. 36).
    unwatch = watchBlocks(store, domain);
  });

  afterEach(async () => {
    unwatch();
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const cli = (...args: string[]) => runTasksCli(args, store, domain, { threadId: "agent-1" });
  const project = () => domain.createProject({ name: "PLG", prefix: "PLG", color: "blue", linkedBbProjectId: "prj_plg" }).project;
  type Status = "todo" | "backlog" | "in_progress" | "on_hold" | "in_review";
  const make = (projectId: string, title: string, status: Status = "backlog", priority: "none" | "low" | "medium" | "high" | "urgent" = "none") => {
    const created = domain.createTask({ projectId, title, status, priority });
    if (!created.ok) throw new Error("task");
    return created.task;
  };
  const get = (id: string) => store.tasks.getTask(id)!;
  const labelsOf = (taskId: string) => store.tasks.listLabelsForTask(taskId).map((l) => l.name).sort();
  const comments = (taskId: string) => store.tasks.listComments(taskId).filter((c) => !c.body.startsWith("Status changed") && !c.body.startsWith("Labels") && !c.body.startsWith("Priority changed")).map((c) => c.body);
  const open = () => blocksTable(store.db).listOpen();

  it("30: block puts the task in Todo with `waiting`, keeps the rows and says it in a comment; the board marks it", async () => {
    const plg = project();
    const work = make(plg.id, "Работа", "in_progress");
    const api = make(plg.id, "API");
    const ui = make(plg.id, "UI");
    const result = await cli("block", work.key, "--by", api.key, "--by", ui.key, "--reason", "нужен API и экран", "--json");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ key: work.key, waitsFor: [api.key, ui.key] });
    expect(get(work.id).status).toBe("todo");
    expect(labelsOf(work.id)).toEqual(["waiting"]);
    expect(open().map((r) => [r.taskId, r.blockerKey, r.reason, r.createdByThreadId])).toEqual([
      [work.id, api.key, "нужен API и экран", "agent-1"],
      [work.id, ui.key, "нужен API и экран", "agent-1"],
    ]);
    expect(comments(work.id).at(-1)).toBe(`Ждёт ${api.key}, ${ui.key}: нужен API и экран. Снимет код, когда все будут Done; снять раньше — \`paseo-tasks unblock ${work.key}\`.`);
    expect(boardBlocks(store)).toEqual([{ taskId: work.id, blockers: [{ key: api.key, status: "backlog" }, { key: ui.key, status: "backlog" }] }]);

    // A second block on the same blocker does not double the row.
    expect((await cli("block", work.key, "--by", api.key, "--reason", "ещё раз")).exitCode).toBe(0);
    expect(open()).toHaveLength(2);

    const shown = await cli("blocks", work.key);
    expect(shown.stdout).toContain(`${work.key} ждёт:\n  ${api.key} (Backlog) — нужен API и экран`);
    const other = await cli("blocks", api.key, "--json");
    expect(JSON.parse(other.stdout)).toMatchObject({ waitsFor: [], waitedBy: [{ key: work.key, status: "todo" }] });
  });

  it("31: a cycle, a closed blocker, the task itself, On Hold / In Review / Done — refused without changes", async () => {
    const plg = project();
    const a = make(plg.id, "A");
    const b = make(plg.id, "B");
    const c = make(plg.id, "C");
    const done = make(plg.id, "Done");
    domain.updateTask({ taskId: done.id, status: "done" });
    const canceled = make(plg.id, "Canceled");
    domain.updateTask({ taskId: canceled.id, status: "canceled" });
    const hold = make(plg.id, "Hold", "on_hold");
    const review = make(plg.id, "Review", "in_review");
    // A waits for B, B waits for C.
    expect((await cli("block", a.key, "--by", b.key, "--reason", "r")).exitCode).toBe(0);
    expect((await cli("block", b.key, "--by", c.key, "--reason", "r")).exitCode).toBe(0);
    const before = { rows: open().length, comments: [a, b, c, hold, review].map((t) => comments(t.id).length), statuses: [a, b, c, hold, review].map((t) => get(t.id).status) };
    const cases: [string[], string][] = [
      [["block", c.key, "--by", a.key, "--reason", "r"], `cycle: ${a.key} ждёт ${b.key} ждёт ${c.key}`],
      [["block", b.key, "--by", a.key, "--reason", "r"], "cycle"],
      [["block", a.key, "--by", a.key, "--reason", "r"], "cannot wait for itself"],
      [["block", c.key, "--by", done.key, "--reason", "r"], "is done"],
      [["block", c.key, "--by", canceled.key, "--reason", "r"], "is canceled"],
      [["block", hold.key, "--by", c.key, "--reason", "r"], "is on_hold"],
      [["block", review.key, "--by", c.key, "--reason", "r"], "is in_review"],
      [["block", done.key, "--by", c.key, "--reason", "r"], "is done"],
      [["block", c.key, "--reason", "r"], "needs --by"],
      [["block", c.key, "--by", hold.key], "needs --reason"],
      [["unblock", c.key], "does not wait"],
    ];
    for (const [argv, error] of cases) {
      const result = await cli(...argv);
      expect(result.exitCode, argv.join(" ")).not.toBe(0);
      expect(result.stderr, argv.join(" ")).toContain(error);
    }
    expect({ rows: open().length, comments: [a, b, c, hold, review].map((t) => comments(t.id).length), statuses: [a, b, c, hold, review].map((t) => get(t.id).status) }).toEqual(before);
    expect(labelsOf(c.id)).toEqual([]);
  });

  it("32: the blocker gets the waiting task's priority, up the chain; never lowered; a later rise of the waiting one too", async () => {
    const plg = project();
    const a = make(plg.id, "A", "todo", "high");
    const b = make(plg.id, "B", "backlog", "low");
    const c = make(plg.id, "C", "backlog", "none");
    const urgent = make(plg.id, "Urgent", "backlog", "urgent");
    expect((await cli("block", b.key, "--by", c.key, "--reason", "r")).exitCode).toBe(0);
    expect(get(c.id).priority).toBe("low");
    expect((await cli("block", a.key, "--by", b.key, "--by", urgent.key, "--reason", "r", "--json")).exitCode).toBe(0);
    expect([get(b.id).priority, get(c.id).priority, get(urgent.id).priority]).toEqual(["high", "high", "urgent"]);
    expect(comments(b.id)).toContain(`Приоритет low → high: её ждёт ${a.key} (high).`);
    // The waiting one goes up later (UI, CLI): the blockers follow on the same change.
    domain.updateTask({ taskId: a.id, priority: "urgent" });
    expect([get(b.id).priority, get(c.id).priority]).toEqual(["urgent", "urgent"]);
    // … and down: the blockers keep theirs.
    domain.updateTask({ taskId: a.id, priority: "low" });
    expect([get(b.id).priority, get(c.id).priority]).toEqual(["urgent", "urgent"]);
  });

  it("33, 34, 36: one of two blockers Done — waits on, no comment; the last Done — `waiting` off, «Дождалась»; without relay.json", async () => {
    const plg = project();
    const work = make(plg.id, "Работа", "todo");
    const api = make(plg.id, "API", "in_progress");
    const ui = make(plg.id, "UI", "todo");
    await cli("block", work.key, "--by", api.key, "--by", ui.key, "--reason", "нужны оба");
    const said = comments(work.id).length;
    domain.updateTask({ taskId: api.id, status: "done" });
    expect(labelsOf(work.id)).toEqual(["waiting"]);
    expect(comments(work.id)).toHaveLength(said);
    expect(open().map((r) => r.blockerKey)).toEqual([ui.key]);
    // Board drag counts as well.
    domain.boardMove({ taskId: ui.id, status: "done" });
    expect(get(ui.id).status).toBe("done");
    expect(labelsOf(work.id)).toEqual([]);
    expect(get(work.id).status).toBe("todo");
    expect(comments(work.id).at(-1)).toBe(`Дождалась ${ui.key}: все блокирующие задачи Done, \`waiting\` снята — задача снова к работе (первой в очереди эстафеты, продолжение в том же рабочем месте и ветке).`);
    expect(open()).toEqual([]);
    expect(boardBlocks(store)).toEqual([]);
    expect(blocksTable(store.db).historyOf(work.id).map((r) => r.resolution)).toEqual(["done", "done"]);
    // Settling again changes nothing.
    expect(settleBlocks(store, domain)).toEqual([]);
  });

  it("35: a blocker canceled or deleted → `waiting` → `rethink` with «пересмотри»; another open one keeps `waiting`", async () => {
    const plg = project();
    const one = make(plg.id, "Одна", "todo");
    const two = make(plg.id, "Две", "todo");
    const gone = make(plg.id, "Отменят");
    const deleted = make(plg.id, "Удалят");
    const still = make(plg.id, "Ещё идёт");
    await cli("block", one.key, "--by", gone.key, "--reason", "r");
    await cli("block", two.key, "--by", deleted.key, "--by", still.key, "--reason", "r");
    domain.updateTask({ taskId: gone.id, status: "canceled" });
    expect(labelsOf(one.id)).toEqual(["rethink"]);
    expect(comments(one.id).at(-1)).toBe(`${gone.key} отменена — пересмотри, нужна ли задача и что делать без неё. Метка \`rethink\`: в очередь — после разбора (снять \`rethink\` или отложить).`);
    await domain.deleteTask({ taskId: deleted.id });
    expect(labelsOf(two.id)).toEqual(["rethink", "waiting"]);
    expect(comments(two.id).at(-1)).toContain(`${deleted.key} удалена — пересмотри`);
    expect(comments(two.id).at(-1)).toContain(`Ещё ждёт ${still.key}.`);
    expect(boardBlocks(store)).toEqual([{ taskId: two.id, blockers: [{ key: still.key, status: "backlog" }] }]);
  });

  it("unblock takes one blocker or all off; the waiting task closed or deleted closes its rows silently", async () => {
    const plg = project();
    const work = make(plg.id, "Работа", "todo");
    const a = make(plg.id, "A");
    const b = make(plg.id, "B");
    await cli("block", work.key, "--by", a.key, "--by", b.key, "--reason", "r");
    const one = await cli("unblock", work.key, "--by", a.key);
    expect(one.exitCode, one.stderr).toBe(0);
    expect(one.stdout).toBe(`${work.key}: Ожидание ${a.key} снято вручную; ещё ждёт ${b.key}.`);
    expect(labelsOf(work.id)).toEqual(["waiting"]);
    const all = await cli("unblock", work.key);
    expect(all.stdout).toBe(`${work.key}: Ожидание ${b.key} снято вручную — \`waiting\` снята, задача снова к работе.`);
    expect(labelsOf(work.id)).toEqual([]);
    expect(blocksTable(store.db).historyOf(work.id).map((r) => r.resolution)).toEqual(["unblocked", "unblocked"]);

    const other = make(plg.id, "Другая", "todo");
    await cli("block", other.key, "--by", a.key, "--reason", "r");
    domain.updateTask({ taskId: other.id, status: "canceled" });
    expect(open()).toEqual([]);
    expect(blocksTable(store.db).historyOf(other.id).map((r) => r.resolution)).toEqual(["closed"]);
  });

  it("MCP: tasks_block, tasks_unblock, tasks_blocks become the CLI's commands", () => {
    expect(BLOCKS_MCP_TOOLS.map((t) => t.name)).toEqual(["tasks_block", "tasks_unblock", "tasks_blocks"]);
    expect(blocksMcpArgv("tasks_block", { key: "PLG-7", by: ["PLG-5", "PLG-6"], reason: "нужен API" })).toEqual(["block", "PLG-7", "--by", "PLG-5", "--by", "PLG-6", "--reason", "нужен API", "--json"]);
    expect(blocksMcpArgv("tasks_unblock", { key: "PLG-7" })).toEqual(["unblock", "PLG-7", "--json"]);
    expect(blocksMcpArgv("tasks_blocks", { key: "PLG-7" })).toEqual(["blocks", "PLG-7", "--json"]);
    expect(blocksMcpArgv("tasks_update", { key: "PLG-7" })).toBeNull();
  });

  it("the board: «Ждёт PLG-5, PLG-6» on the card, blocked Todo at the bottom of the column", () => {
    const marks = { byTask: new Map([["b", [{ key: "PLG-5", status: "todo" }, { key: "PLG-6", status: null }]]]) };
    expect(blockText({ id: "b", status: "todo" }, marks)).toBe("Ждёт PLG-5, PLG-6");
    expect(blockText({ id: "b", status: "done" }, marks)).toBeNull();
    expect(blockText({ id: "a", status: "todo" }, marks)).toBeNull();
    const tasks = [{ id: "b", status: "todo" }, { id: "a", status: "todo" }, { id: "c", status: "in_progress" }];
    expect(sinkBlocked(tasks, marks).map((t) => t.id)).toEqual(["a", "c", "b"]);
  });
});
