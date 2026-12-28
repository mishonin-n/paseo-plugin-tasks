// Fork: a turn and the agent's comments are ordered by ULID, not by millisecond times
// (PLG-109, FORK.md «Turn marks»). Time is frozen here, so every step lands in one millisecond:
// the case that made the upstream test «reports a quiet worker once until it reports again» fail.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTasksCli } from "../server/cli-runner";
import {
  createApiStore,
  createDomainHandlers,
  registerLifecycleHooks,
  type TasksApiStore,
  type TasksDomain,
} from "../server/domain";
import { isUlidMark, markLowerBound, ulidFloorOf } from "../server/fork/turn-mark";
import { openTasksDatabase } from "../server/sqlite";
import { createUlid } from "../server/store";

type Handler = (event: unknown, context: unknown) => unknown;

describe("turn marks (PLG-109)", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  const hooks = new Map<string, Handler>();
  // No delivery to the lead here: its notice on the parent task is what is checked.
  const paseo = {};
  const fire = (name: string, event: unknown) =>
    hooks.get(name)!(event, { paseo, signal: new AbortController().signal });
  const agentRef = (id: string) => ({ id, workspaceId: null, parentAgentId: null, provider: "codex", cwd: "/tmp", title: null });

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-28T04:00:00.000Z"));
    tempDir = await mkdtemp(join(tmpdir(), "tasks-turn-mark-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => paseo as never, undefined, async () => true);
    hooks.clear();
    registerLifecycleHooks({ on: (name: string, handler: Handler) => hooks.set(name, handler) } as never, store, () => {}, async () => true);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  function setup() {
    const project = domain.createProject({ name: "Mark", prefix: "MARK", color: "blue", linkedBbProjectId: "prj_mark" }).project;
    const parent = domain.createTask({ projectId: project.id, title: "Lead", status: "in_progress" });
    if (!parent.ok) throw new Error("parent");
    const sub = domain.createTask({ projectId: project.id, title: "Work", status: "in_progress", parentTaskId: parent.task.id });
    if (!sub.ok) throw new Error("sub");
    store.tasks.upsertTaskThread({ taskId: parent.task.id, threadId: "agent-lead", workspaceId: null, presetName: "Lead", title: "Lead", liveStatus: "idle" });
    store.tasks.upsertTaskThread({ taskId: sub.task.id, threadId: "agent-worker", workspaceId: null, presetName: "Worker", title: "Worker", liveStatus: "idle" });
    return { sub: sub.task, parent: parent.task };
  }
  const started = () => fire("agent.turn_started", { agent: agentRef("agent-worker"), turnId: "t" });
  const ended = () =>
    fire("agent.turn_ended", { agent: agentRef("agent-worker"), turnId: "t", outcome: { kind: "completed" }, timeline: [] });
  const report = (key: string, body: string) => runTasksCli(["comment", key, "--body", body], store, domain, { threadId: "agent-worker" });
  const stops = async (taskId: string) =>
    (await domain.listComments({ taskId }, null)).comments.filter((c) => c.body.includes("stopped without reporting")).length;

  it("a report made in the same millisecond just before the turn does not count for the turn", async () => {
    const { sub, parent } = setup();
    await started();
    await ended();
    expect(await stops(sub.id)).toBe(1);

    await report(sub.key, "Back on it");
    await started();
    await ended();
    expect(Date.now()).toBe(Date.parse("2026-12-28T04:00:00.000Z"));
    expect(await stops(sub.id)).toBe(2);
    expect(await stops(parent.id)).toBe(2);
  });

  it("a report made in the same millisecond during the turn counts for it", async () => {
    const { sub, parent } = setup();
    await started();
    await report(sub.key, "Done the API");
    await ended();
    expect(await stops(sub.id)).toBe(0);
    expect(await stops(parent.id)).toBe(0);
  });

  it("a report made in the same millisecond before the stop notice does not reopen reporting", async () => {
    const { sub, parent } = setup();
    // A report in the stop notice's millisecond, written before it, was counted as "since the stop".
    store.tasks.createComment({ taskId: sub.id, kind: "agent", authorName: "agent (agent-worker)", threadId: "agent-worker", body: "Earlier note" });
    store.tasks.createComment({ taskId: sub.id, kind: "system", authorName: "Tasks", presetName: "Worker", threadId: "agent-worker", body: "Worker stopped without reporting." });
    const stop = store.tasks.lastSilentStopAt(sub.id, "agent-worker");
    expect(stop && isUlidMark(stop)).toBe(true);
    await started();
    await ended();
    expect(await stops(sub.id)).toBe(1);
    expect(await stops(parent.id)).toBe(0);
  });

  it("a turn start stored as an ISO time keeps its old meaning", async () => {
    const { sub, parent } = setup();
    const thread = store.tasks.listTaskThreadsByThreadId("agent-worker")[0]!;
    vi.setSystemTime(new Date("2026-12-28T04:00:01.000Z"));
    store.tasks.setTaskThreadTurnStartedAt(thread.id, new Date().toISOString());
    await report(sub.key, "Same millisecond, after the start");
    await ended();
    expect(await stops(sub.id)).toBe(0);
    expect(await stops(parent.id)).toBe(0);

    store.tasks.setTaskThreadTurnStartedAt(thread.id, "2026-12-28T04:00:02.000Z");
    vi.setSystemTime(new Date("2026-12-28T04:00:02.000Z"));
    await ended();
    expect(await stops(sub.id)).toBe(1);
    expect(await stops(parent.id)).toBe(1);
  });

  it("orders marks with comment ids", () => {
    const before = createUlid();
    const mark = createUlid();
    const after = createUlid();
    expect(before < mark && mark < after).toBe(true);
    expect(markLowerBound(mark)).toBe(mark);
    const floor = ulidFloorOf("2026-12-28T04:00:00.000Z");
    expect(floor).toHaveLength(26);
    expect(floor <= before && before.slice(0, 10) === floor.slice(0, 10)).toBe(true);
    expect(markLowerBound("2026-12-28T04:00:00.000Z")).toBe(floor);
    expect(ulidFloorOf("2026-12-28T03:59:59.999Z") < floor).toBe(true);
    expect(() => ulidFloorOf("not a time")).toThrow();
  });
});
