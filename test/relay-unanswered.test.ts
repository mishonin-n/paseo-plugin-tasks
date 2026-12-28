// Fork tests (FORK.md): a comment nobody got goes to Needs you when the relay does not carry the task
// (PLG-24, design/README.md §19l). The Telegram plugin only writes the comment with --notify; Tasks wakes the
// card's live agent, the relay takes a task of its chain back to work, and the rest shows in Needs you.
// Review 28.12: the comment of a script on a task without agents and without the relay stayed unseen
// ({ notifiedCount: 0, status: "on_hold", inNeedsYou: false }).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { startRelay, type RelayHandle } from "../server/relay";
import { setRelayPaused } from "../server/relay/control";
import { openTasksDatabase } from "../server/sqlite";

const fakeServer = { on: () => () => {}, handle: () => {} };

describe("PLG-24: a comment nobody got, on a task the relay does not carry → Needs you", () => {
  let dir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let relay: RelayHandle | null;
  let sent: [string, string][];
  let logs: string[];
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tasks-unanswered-"));
    // The CLI takes an agent's id from the environment; the Telegram plugin's process has none.
    for (const name of ["PASEO_HOME", "PASEO_AGENT_ID", "BB_THREAD_ID"]) saved[name] = process.env[name];
    process.env.PASEO_HOME = dir;
    delete process.env.PASEO_AGENT_ID;
    delete process.env.BB_THREAD_ID;
    store = createApiStore(openTasksDatabase(join(dir, "tasks.db")), dir);
    sent = [];
    logs = [];
    const paseo = { agents: { ref: (id: string) => ({ send: async (text: string) => void sent.push([id, text]) }) } };
    domain = createDomainHandlers(store, () => paseo as never);
    relay = null;
  });

  afterEach(async () => {
    relay?.stop();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });

  function start() {
    relay = startRelay(fakeServer as never, { store, domain, getPaseo: () => null, intervalMs: 3_600_000, debounceMs: 3_600_000, log: (m) => void logs.push(m) });
  }

  async function config(board: Record<string, unknown> = {}) {
    await writeFile(join(dir, "relay.json"), `// relay\n${JSON.stringify({ version: 2, id: "factory", mode: "live", projects: ["PLG"], homeTask: "PLG-1", presets: { executor: "Dev", reviewers: ["Review"], handoff: "Handoff" }, ...board })}`);
  }

  function card(prefix = "PLG", status: "on_hold" | "todo" | "backlog" = "on_hold") {
    const project = store.tasks.listProjects().find((p) => p.prefix === prefix) ?? domain.createProject({ name: prefix, prefix, color: "blue", linkedBbProjectId: "prj_demo" }).project;
    const created = domain.createTask({ projectId: project.id, title: "Опрос в чате", status });
    if (!created.ok) throw new Error("task");
    return created.task;
  }

  // What the Telegram plugin runs: `paseo-tasks comment KEY --notify --json --body …`, no agent in its environment.
  async function telegram(key: string, body = "**Ответ владельца в Telegram:** да") {
    const result = await runTasksCli(["comment", key, "--notify", "--json", "--body", body], store, domain);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout).comment as { id: string; notifiedCount: number };
  }

  const needsYou = () => domain.listTasks({ needsYou: true, limit: 100 }).tasks.map((t) => [t.key, t.attention]);
  const feed = () => relay!.state.listEvents({ limit: 50 }).map((e) => e.text);

  it("no relay.json: the comment is kept, nobody got it — the task is in Needs you as «comment»", async () => {
    start();
    const task = card();
    const comment = await telegram(task.key);
    expect(comment.notifiedCount).toBe(0);
    expect(store.tasks.listComments(task.id).map((c) => c.body)).toContain("**Ответ владельца в Telegram:** да");
    expect(needsYou()).toEqual([[task.key, "comment"]]);
    expect(store.tasks.getTask(task.id)?.status).toBe("on_hold");
    expect(logs.join("\n")).toContain(`${task.key}: комментарий от cli не получил ни один агент, а задачу эстафета не ведёт — эстафеты нет (нет relay.json)`);
    // A broken relay.json stops the relay: the same.
    await writeFile(join(dir, "relay.json"), "{ broken");
    const broken = card();
    await telegram(broken.key);
    expect(needsYou()).toContainEqual([broken.key, "comment"]);
    expect(logs.join("\n")).toContain("relay.json с ошибкой, эстафета стоит");
  });

  it("the board off, dry-run, on pause, the project out of the relay — Needs you, with a feed row that says why", async () => {
    start();
    const cases: [Record<string, unknown>, () => void, string][] = [
      [{ enabled: false }, () => {}, "эстафета выключена (enabled: false)"],
      [{ mode: "dry-run" }, () => {}, "эстафета в пробном режиме (dry-run)"],
      [{}, () => void setRelayPaused(store, true, "owner"), "эстафета на паузе"],
    ];
    for (const [board, before, why] of cases) {
      await config(board);
      before();
      const task = card();
      await telegram(task.key);
      expect(needsYou()).toContainEqual([task.key, "comment"]);
      expect(feed().some((t) => t.startsWith(`${task.key}: комментарий от cli не получил ни один агент`) && t.includes(why))).toBe(true);
      setRelayPaused(store, false, "owner");
    }
    await config();
    const other = card("PRO");
    await telegram(other.key);
    expect(needsYou()).toContainEqual([other.key, "comment"]);
    expect(feed().some((t) => t.includes("проект PRO вне эстафеты"))).toBe(true);
  });

  it("the relay carries the task: not in Needs you — it takes the task back to work itself", async () => {
    await config();
    start();
    const task = card();
    const comment = await telegram(task.key);
    expect(comment.notifiedCount).toBe(0);
    expect(needsYou()).toEqual([]);
  });

  it("a live agent of the card got it, or the owner wrote it on the board — not in Needs you", async () => {
    start();
    const task = card();
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "agent-1", presetName: "Dev", title: "Dev", liveStatus: "idle" });
    expect((await telegram(task.key)).notifiedCount).toBe(1);
    expect(sent.map(([id]) => id)).toEqual(["agent-1"]);
    const lonely = card();
    // The board's own comment box: delivery not awaited, the owner sees what he wrote.
    await domain.createComment({ taskId: lonely.id, body: "сам посмотрю", notify: true });
    // An agent's comment with --notify is not «nobody got it» for the owner either.
    await runTasksCli(["comment", lonely.key, "--notify", "--body", "передаю"], store, domain, { threadId: "agent-9" });
    expect(needsYou()).toEqual([]);
  });

  it("anything newer on the task takes it out of Needs you: a status change, another comment, Done", async () => {
    start();
    const moved = card();
    await telegram(moved.key);
    domain.updateTask({ taskId: moved.id, status: "todo" });
    const answered = card();
    await telegram(answered.key);
    await domain.createComment({ taskId: answered.id, body: "понял, беру", notify: false, kind: "agent", authorName: "agent (x)", threadId: "x" });
    const done = card();
    await telegram(done.key);
    expect(needsYou().map(([key]) => key)).toEqual([done.key]);
    store.tasks.updateTask(done.id, { status: "done" });
    expect(needsYou()).toEqual([]);
    // A second message after the move puts it back: the newest comment is unanswered again.
    await telegram(moved.key, "**Слушатель Telegram: новый ответ в @undua**\n\n> ещё вопрос");
    expect(needsYou()).toEqual([[moved.key, "comment"]]);
  });
});
