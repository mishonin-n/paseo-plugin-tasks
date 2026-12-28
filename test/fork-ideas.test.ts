// Fork: agents' proposals (ideas) from the CLI and MCP — `list --ideas`, `update --accept`,
// `update --dismiss --reason` (PLG-109). Upstream lets only the composer pill accept or dismiss them.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTasksBridge } from "../server/bridge";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { openTasksDatabase } from "../server/sqlite";

describe("proposals from the CLI and MCP (PLG-109)", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-ideas-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
  });

  afterEach(async () => {
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const cli = (...args: string[]) => runTasksCli(args, store, domain, { threadId: "agent-1" });
  const json = async (...args: string[]) => {
    const result = await cli(...args, "--json");
    return { exitCode: result.exitCode, body: JSON.parse(result.stdout) };
  };
  const project = (prefix: string) =>
    domain.createProject({ name: prefix, prefix, color: "blue", linkedBbProjectId: `prj_${prefix}` }).project;
  const make = (projectId: string, title: string, idea: boolean, extra: { status?: "todo" | "backlog"; description?: string } = {}) => {
    const created = domain.createTask({ projectId, title, idea, status: extra.status, description: extra.description });
    if (!created.ok) throw new Error("task");
    return created.task;
  };
  const keys = (tasks: { key: string }[]) => tasks.map((task) => task.key).sort();
  const comments = (taskId: string) => store.tasks.listComments(taskId).map((comment) => comment.body);

  describe("list --ideas", () => {
    it("lists the project's proposals, which plain list and search do not show", async () => {
      const plg = project("PLG");
      const dst = project("DST");
      const task = make(plg.id, "Live board", false);
      const a = make(plg.id, "Flaky test: reports a quiet worker once", true);
      const b = make(plg.id, "Again: quiet worker test fails", true, { description: "tasks.test.ts" });
      const other = make(plg.id, "Relay feed per project", true);
      make(dst.id, "quiet worker in DST", true);

      expect(keys((await json("list", "--project", "PLG")).body.tasks)).toEqual([task.key]);
      expect((await json("list", "--project", "PLG", "--search", "quiet worker")).body.tasks).toEqual([]);

      const ideas = await json("list", "--project", "PLG", "--ideas");
      expect(ideas.exitCode).toBe(0);
      expect(keys(ideas.body.tasks)).toEqual(keys([a, b, other]));
      expect(ideas.body.tasks.every((t: { idea: boolean }) => t.idea)).toBe(true);

      const found = await json("list", "--project", "PLG", "--ideas", "--search", "quiet worker");
      expect(keys(found.body.tasks)).toEqual(keys([a, b]));
      // Every project without --project; the key is searched too.
      expect((await json("list", "--ideas", "--search", "quiet worker")).body.tasks).toHaveLength(3);
      expect(keys((await json("list", "--ideas", "--search", other.key)).body.tasks)).toEqual([other.key]);

      const text = await cli("list", "--project", "PLG", "--ideas", "--search", "quiet worker");
      expect(text.stdout).toContain(a.key);
      expect(text.stdout).toContain(b.key);
      expect(text.stdout).not.toContain(other.key);
      expect((await cli("list", "--ideas", "--search", "nothing like it")).stdout).toBe("No proposals.");
    });

    it("keeps to --limit and says there are more", async () => {
      const plg = project("PLG");
      for (let i = 0; i < 3; i += 1) make(plg.id, `Idea ${i}`, true);
      const page = await json("list", "--ideas", "--limit", "2");
      expect(page.body).toMatchObject({ more: true, limit: 2 });
      expect(page.body.tasks).toHaveLength(2);
      expect((await cli("list", "--ideas", "--limit", "2")).stdout).toContain("More proposals than --limit 2");
      expect((await cli("list", "--ideas", "--limit", "0")).exitCode).not.toBe(0);
    });
  });

  describe("update --accept", () => {
    it("turns a proposal into a task in its own status, seen by list and the relay's filters", async () => {
      const plg = project("PLG");
      const idea = make(plg.id, "Designer's verdict", true, { status: "todo" });
      const accepted = await json("update", idea.key, "--accept");
      expect(accepted.exitCode).toBe(0);
      expect(accepted.body.task).toMatchObject({ key: idea.key, idea: false, status: "todo" });
      expect(keys((await json("list", "--project", "PLG")).body.tasks)).toEqual([idea.key]);
      expect((await json("show", idea.key)).body.task.idea).toBe(false);
      expect(comments(idea.id)).toContain("Idea accepted by agent (agent-1)");
      expect((await json("list", "--ideas")).body.tasks).toEqual([]);
    });

    it("a proposal made without a status is accepted into Backlog; --status and --priority set them", async () => {
      const plg = project("PLG");
      const first = make(plg.id, "First", true);
      expect((await json("update", first.key, "--accept")).body.task).toMatchObject({ idea: false, status: "backlog" });
      const second = make(plg.id, "Second", true);
      const moved = await json("update", second.key, "--accept", "--status", "todo", "--priority", "high");
      expect(moved.body.task).toMatchObject({ idea: false, status: "todo", priority: "high" });
      expect(comments(second.id)).toEqual(expect.arrayContaining(["Idea accepted by agent (agent-1)", "Status changed to Todo by agent (agent-1)"]));
    });

    it("on a task that is not a proposal it fails and changes nothing", async () => {
      const plg = project("PLG");
      const task = make(plg.id, "Plain task", false);
      const before = store.tasks.getTask(task.id);
      const result = await json("update", task.key, "--accept", "--status", "todo");
      expect(result.exitCode).not.toBe(0);
      expect(result.body.error).toMatchObject({ code: "not_an_idea" });
      expect(store.tasks.getTask(task.id)).toEqual(before);
      expect(comments(task.id)).toEqual([]);
    });

    it("refuses statuses past the start, other update fields and --reason, without changes", async () => {
      const plg = project("PLG");
      const idea = make(plg.id, "Idea", true);
      for (const args of [
        ["--status", "done"],
        ["--status", "canceled"],
        ["--status", "in_review"],
        ["--title", "New"],
        ["--add-label", "bug"],
        ["--reason", "why"],
        ["--dismiss", "--reason", "why"],
      ]) {
        const result = await cli("update", idea.key, "--accept", ...args);
        expect(result.exitCode, args.join(" ")).not.toBe(0);
      }
      expect(store.tasks.getTask(idea.id)).toMatchObject({ idea: true, status: "backlog", title: "Idea" });
      expect(comments(idea.id)).toEqual([]);
    });
  });

  describe("update --dismiss", () => {
    it("cancels the proposal with the reason in a comment, and it leaves needs-you", async () => {
      const plg = project("PLG");
      const original = make(plg.id, "Quiet worker test fails", true);
      const copy = make(plg.id, "Quiet worker test fails again", true);
      expect(keys((await json("list", "--needs-you")).body.tasks)).toEqual(keys([original, copy]));

      const result = await json("update", copy.key, "--dismiss", "--reason", `дубль ${original.key}`);
      expect(result.exitCode).toBe(0);
      expect(result.body.task).toMatchObject({ key: copy.key, idea: false, status: "canceled" });
      expect(comments(copy.id)).toEqual(
        expect.arrayContaining([
          "Idea dismissed by agent (agent-1)",
          "Status changed to Canceled by agent (agent-1)",
          `Proposal dismissed: дубль ${original.key}`,
        ]),
      );
      const reason = store.tasks.listComments(copy.id).find((comment) => comment.body.startsWith("Proposal dismissed"));
      expect(reason).toMatchObject({ kind: "agent", threadId: "agent-1" });
      expect(keys((await json("list", "--needs-you")).body.tasks)).toEqual([original.key]);
      expect(keys((await json("list", "--ideas")).body.tasks)).toEqual([original.key]);
    });

    it("needs a reason, refuses a task and other fields, without changes", async () => {
      const plg = project("PLG");
      const idea = make(plg.id, "Idea", true);
      const task = make(plg.id, "Task", false);
      expect((await json("update", idea.key, "--dismiss")).body.error).toMatchObject({ code: "missing_required" });
      expect((await cli("update", idea.key, "--dismiss", "--reason", "  ")).exitCode).not.toBe(0);
      expect((await cli("update", idea.key, "--dismiss", "--reason", "x", "--status", "todo")).exitCode).not.toBe(0);
      expect((await json("update", task.key, "--dismiss", "--reason", "x")).body.error).toMatchObject({ code: "not_an_idea" });
      expect(store.tasks.getTask(idea.id)).toMatchObject({ idea: true, status: "backlog" });
      expect(store.tasks.getTask(task.id)).toMatchObject({ idea: false, status: "backlog" });
      expect([...comments(idea.id), ...comments(task.id)]).toEqual([]);
    });
  });

  it("MCP: tasks_list ideas, tasks_update accept and dismiss with reason", async () => {
    const plg = project("PLG");
    const a = make(plg.id, "quiet worker one", true);
    const b = make(plg.id, "quiet worker two", true);
    const task = make(plg.id, "plain", false);
    const bridge = await startTasksBridge(store, domain);
    const headers = { "content-type": "application/json", authorization: `Bearer ${bridge.token}`, "x-paseo-agent-id": "codex-1" };
    const rpc = async (method: string, params?: unknown) =>
      (await fetch(`${bridge.url}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json())).result;
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await rpc("tools/call", { name, arguments: args });
      return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
    };
    try {
      const tools = (await rpc("tools/list")).tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
      expect(Object.keys(tools.find((t) => t.name === "tasks_list")!.inputSchema.properties)).toContain("ideas");
      expect(Object.keys(tools.find((t) => t.name === "tasks_update")!.inputSchema.properties)).toEqual(expect.arrayContaining(["accept", "dismiss", "reason"]));

      expect(keys((await call("tasks_list", { project: "PLG", ideas: true, search: "quiet worker" })).body.tasks)).toEqual(keys([a, b]));
      expect(keys((await call("tasks_list", { project: "PLG" })).body.tasks)).toEqual([task.key]);

      const accepted = await call("tasks_update", { key: a.key, accept: true, status: "todo" });
      expect(accepted.isError).toBe(false);
      expect(accepted.body.task).toMatchObject({ idea: false, status: "todo" });
      expect(comments(a.id)).toContain("Idea accepted by agent (codex-1)");

      const dismissed = await call("tasks_update", { key: b.key, dismiss: true, reason: `дубль ${a.key}` });
      expect(dismissed.body.task).toMatchObject({ idea: false, status: "canceled" });
      expect(comments(b.id)).toContain(`Proposal dismissed: дубль ${a.key}`);

      const refused = await call("tasks_update", { key: task.key, accept: true });
      expect(refused.isError).toBe(true);
      expect(store.tasks.getTask(task.id)).toMatchObject({ idea: false, status: "backlog" });
    } finally {
      await bridge.close();
    }
  });
});
