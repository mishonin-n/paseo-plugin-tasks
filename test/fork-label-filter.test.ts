// Fork: `list --label <name>` without `--project` lists every project's tasks with a label of that name;
// MCP `tasks_list` takes `label` (PLG-263). Labels are per project: upstream took the first label with the
// name and listed only its project's tasks.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTasksBridge } from "../server/bridge";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { openTasksDatabase } from "../server/sqlite";

describe("list --label across projects (PLG-263)", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-label-filter-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
  });

  afterEach(async () => {
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const json = async (...args: string[]) => {
    const result = await runTasksCli([...args, "--json"], store, domain, { threadId: "agent-1" });
    return { exitCode: result.exitCode, stderr: result.stderr, body: result.exitCode === 0 ? JSON.parse(result.stdout) : null };
  };
  const project = (prefix: string) =>
    domain.createProject({ name: prefix, prefix, color: "blue", linkedBbProjectId: `prj_${prefix}` }).project;
  const label = (projectId: string, name: string) => store.tasks.createLabel({ projectId, name, color: "red" });
  const make = (projectId: string, title: string, labelIds: string[]) => {
    const created = domain.createTask({ projectId, title });
    if (!created.ok) throw new Error("task");
    if (labelIds.length > 0) domain.updateTask({ taskId: created.task.id, labelIds, authorName: "cli" });
    return created.task;
  };
  const keys = (tasks: { key: string }[]) => tasks.map((task) => task.key).sort();

  const board = () => {
    const dst = project("DST");
    const fvp = project("FVP");
    const plg = project("PLG");
    const dstOwner = label(dst.id, "owner");
    const fvpOwner = label(fvp.id, "Owner");
    const fvpBug = label(fvp.id, "bug");
    label(plg.id, "bug");
    return {
      dst: make(dst.id, "DST step", [dstOwner.id]),
      fvp: make(fvp.id, "FVP step", [fvpOwner.id]),
      fvpBug: make(fvp.id, "FVP bug", [fvpBug.id]),
      plain: make(plg.id, "PLG plain", []),
    };
  };

  it("without --project: tasks of every project with a label of the name, case-insensitive", async () => {
    const t = board();
    const all = await json("list", "--label", "owner");
    expect(all.exitCode).toBe(0);
    expect(keys(all.body.tasks)).toEqual(keys([t.dst, t.fvp]));
    expect(keys((await json("list", "--label", "OWNER")).body.tasks)).toEqual(keys([t.dst, t.fvp]));
  });

  it("several labels are any of them, across projects", async () => {
    const t = board();
    expect(keys((await json("list", "--label", "owner", "--label", "bug")).body.tasks)).toEqual(keys([t.dst, t.fvp, t.fvpBug]));
  });

  it("with --project: that project's label only, as before; a name no project has is an error", async () => {
    const t = board();
    expect(keys((await json("list", "--project", "FVP", "--label", "owner")).body.tasks)).toEqual([t.fvp.key]);
    expect(keys((await json("list", "--project", "DST", "--label", "owner")).body.tasks)).toEqual([t.dst.key]);
    const missing = await json("list", "--project", "PLG", "--label", "owner");
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain("label not found: owner");
    expect((await json("list", "--label", "nope")).exitCode).not.toBe(0);
  });

  it("MCP tasks_list: label without project lists every project's tasks", async () => {
    const t = board();
    const bridge = await startTasksBridge(store, domain);
    const headers = { "content-type": "application/json", authorization: `Bearer ${bridge.token}`, "x-paseo-agent-id": "codex-1" };
    const rpc = async (method: string, params?: unknown) =>
      (await fetch(`${bridge.url}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json())).result;
    const call = async (args: Record<string, unknown>) => {
      const result = await rpc("tools/call", { name: "tasks_list", arguments: args });
      return { isError: result.isError === true, text: result.content[0].text as string };
    };
    try {
      const tools = (await rpc("tools/list")).tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
      expect(Object.keys(tools.find((tool) => tool.name === "tasks_list")!.inputSchema.properties)).toContain("label");
      expect(keys(JSON.parse((await call({ label: "owner" })).text).tasks)).toEqual(keys([t.dst, t.fvp]));
      expect(keys(JSON.parse((await call({ label: "owner", project: "FVP" })).text).tasks)).toEqual([t.fvp.key]);
      expect(keys(JSON.parse((await call({})).text).tasks)).toEqual(keys([t.dst, t.fvp, t.fvpBug, t.plain]));
    } finally {
      await bridge.close();
    }
  });
});
