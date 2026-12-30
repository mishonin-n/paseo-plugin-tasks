// PLG-101: why a task waits in the queue — `relay status` names it per task (the shared folder and who
// works there, the project's limit, the board's limit, the day's launches, another task), and the feed
// says the shared folder's hold once per pair (task, who holds it), not once a day per project.
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import type { Action, ChainSnapshot, LiveAgent, TaskView } from "../server/relay/model";
import type { RelayRun } from "../server/relay/state";
import { waitsText } from "../server/fork/cli";

const NOW = Date.parse("2026-12-28T05:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;

function config(chainPatch: Record<string, unknown> = {}, top: Record<string, unknown> = {}): RelayConfig {
  const parsed = parseRelayConfig(
    JSON.stringify({
      version: 1,
      notifyCommand: ["notify", "{taskKey}", "{message}"],
      maxAgents: 6,
      ...top,
      chains: [
        {
          id: "factory",
          mode: "live",
          concurrency: 6,
          projects: ["PLG", "SRC"],
          homeTask: "PLG-1",
          handoff: { preset: "Handoff" },
          executors: {
            PLG: { preset: "Dev", reviewPresets: ["Review Codex"] },
            SRC: { preset: "Folder Dev", reviewPresets: ["Review Codex"] },
          },
          ...chainPatch,
        },
      ],
    }),
  );
  if (parsed.status !== "ok") throw new Error(parsed.status === "invalid" ? parsed.error : "missing");
  return parsed.config;
}

let seq = 0;
function task(key: string, patch: Partial<TaskView> = {}): TaskView {
  seq += 1;
  return {
    id: `t-${key}`,
    key,
    prefix: key.split("-")[0]!,
    title: `Task ${key}`,
    status: "todo",
    priority: "none",
    position: seq,
    createdAt: iso(60 * MIN - seq * 1000),
    updatedAt: iso(30 * MIN),
    labels: [],
    stopped: false,
    threads: [],
    comments: [],
    ...patch,
  };
}

function run(patch: Partial<RelayRun> & Pick<RelayRun, "role" | "taskId">): RelayRun {
  seq += 1;
  return {
    id: `r-${seq}`,
    chainId: "factory",
    agentId: `a-${seq}`,
    workspaceId: `w-${seq}`,
    presetName: patch.role === "reviewer" ? "Review Codex" : "Folder Dev",
    provider: patch.role === "reviewer" ? "codex" : "claude",
    attempt: 1,
    reason: null,
    startedAt: iso(20 * MIN),
    endedAt: null,
    outcome: null,
    detail: null,
    reportCommentId: null,
    suggestion: null,
    headBefore: null,
    turns: 0,
    lastTurn: null,
    lastTurnAt: null,
    lastError: null,
    lastMessage: null,
    nudgeTurns: null,
    handedOffTo: null,
    ...patch,
  };
}

const agent = (id: string): LiveAgent => ({ id, status: "running", pendingPermissionIds: [], provider: "claude", workspaceId: null, updatedAt: iso(MIN) });

function snap(patch: Partial<ChainSnapshot> & { tasks?: TaskView[]; cfg?: RelayConfig } = {}): ChainSnapshot {
  const cfg = patch.cfg ?? config();
  const home = task("PLG-1", { status: "backlog", title: "Home" });
  const tasks = [...(patch.tasks ?? []), home];
  return {
    now: NOW,
    config: cfg,
    chain: cfg.chains[0] as ChainConfig,
    state: { chainId: "factory", asleepSince: null, firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: null, ownerSeen: "2026-01-01T00:00:00.000Z", paused: null, pausedAt: null, pausedBy: null },
    home,
    live: new Map(),
    openRuns: [],
    runsToday: [],
    taskRuns: new Map(),
    resumes: [],
    unhandedReports: [],
    boardWorkingElsewhere: 0,
    planMtime: null,
    // Both projects' Todo is sorted: the handoff does not triage it in these passes.
    inboxTriaged: new Set(tasks.map((t) => t.id)),
    presets: [
      { id: "p-dev", name: "Dev", providerId: "claude", fallbackPresetIds: [], environmentKind: "new-worktree" },
      { id: "p-folder", name: "Folder Dev", providerId: "claude", fallbackPresetIds: [], environmentKind: "project-default" },
      { id: "p-rc", name: "Review Codex", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-h", name: "Handoff", providerId: "claude", fallbackPresetIds: [] },
    ],
    reviewHeads: new Map(),
    dryRun: false,
    ...patch,
    tasks,
  } as ChainSnapshot;
}

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const waitsOf = (actions: Action[]) => of(actions, "summary")[0]!.waits ?? [];
const reasonOf = (actions: Action[], key: string) => waitsOf(actions).find((w) => w.key === key)?.reason;

// SRC-18 at work in SRC's shared folder (a relay run), SRC-16 in Todo behind it — PLG-100.
function srcBusy(holder = "SRC-18", extra: Partial<ChainSnapshot> & { tasks?: TaskView[]; cfg?: RelayConfig } = {}) {
  const r = run({ role: "executor", taskId: `t-${holder}` });
  return snap({
    ...extra,
    tasks: [task(holder, { status: "in_progress" }), task("SRC-16"), ...(extra.tasks ?? [])],
    openRuns: [r, ...(extra.openRuns ?? [])],
    live: new Map([[r.agentId!, agent(r.agentId!)]]),
  });
}

describe("relay: why a task waits in the queue (PLG-101)", () => {
  it("names the shared folder and who works there, for each task of the queue", () => {
    const actions = decide(srcBusy("SRC-18", { tasks: [task("SRC-20")] }));
    expect(of(actions, "launchExecutor")).toHaveLength(0);
    expect(of(actions, "summary")[0]!.queued).toBe(2);
    expect(reasonOf(actions, "SRC-16")).toBe("общая папка SRC — работает SRC-18");
    expect(reasonOf(actions, "SRC-20")).toBe("общая папка SRC — работает SRC-18");
    expect(waitsOf(actions).every((w) => w.queued)).toBe(true);
  });

  it("an agent started by hand holds the folder too, by its task's key", () => {
    const actions = decide(
      snap({
        tasks: [
          task("SRC-9", { status: "in_progress", threads: [{ threadId: "h1", liveStatus: "running", workspaceId: null, presetName: null, attachedAt: iso(MIN) }] }),
          task("SRC-16"),
        ],
        live: new Map([["h1", agent("h1")]]),
      }),
    );
    expect(reasonOf(actions, "SRC-16")).toBe("общая папка SRC — работает SRC-9");
  });

  it("the second task of a pass waits for the first one the same pass started", () => {
    const actions = decide(snap({ tasks: [task("SRC-16"), task("SRC-20")] }));
    expect(of(actions, "launchExecutor").map((a) => a.taskId)).toEqual(["t-SRC-16"]);
    expect(waitsOf(actions).map((w) => w.key)).toEqual(["SRC-20"]);
    expect(reasonOf(actions, "SRC-20")).toBe("общая папка SRC — работает SRC-16");
  });

  it("the feed says the shared folder's hold once per pair (task, who holds it), not once a day per project", () => {
    const noteOf = (actions: Action[]) => of(actions, "journal").find((j) => j.text.includes("общей папке"))!;
    const first = noteOf(decide(srcBusy("SRC-18")));
    expect(first.text).toBe("SRC: работа в общей папке проекта, SRC-16 ждёт, пока закончит SRC-18.");
    expect(first.taskId).toBe("t-SRC-16");
    // The same pair on the next pass: the same once-key — no new line.
    expect(noteOf(decide(srcBusy("SRC-18"))).onceKey).toBe(first.onceKey);
    // Another task holds the folder the same day: a new line (the old key was shared-folder:SRC:<day>).
    const next = noteOf(decide(srcBusy("SRC-4")));
    expect(next.text).toContain("пока закончит SRC-4");
    expect(next.onceKey).not.toBe(first.onceKey);
    // Another task waits for the same holder: its own line.
    const other = of(decide(srcBusy("SRC-18", { tasks: [task("SRC-20")] })), "journal").filter((j) => j.text.includes("общей папке"));
    expect(other.map((j) => j.taskId).sort()).toEqual(["t-SRC-16", "t-SRC-20"]);
    expect(new Set(other.map((j) => j.onceKey)).size).toBe(2);
  });

  it("the project's limit, the board's limit and the day's launches", () => {
    // projectLimits: one agent at a time in PLG; PLG-5 is at work in its worktree.
    const r = run({ role: "executor", taskId: "t-PLG-5", presetName: "Dev" });
    const live = new Map([[r.agentId!, agent(r.agentId!)]]);
    const limited = decide(snap({ cfg: config({ projectLimits: { PLG: { executors: 1 } } }), tasks: [task("PLG-5", { status: "in_progress" }), task("PLG-6")], openRuns: [r], live }));
    expect(reasonOf(limited, "PLG-6")).toBe("лимит проекта PLG: занято 1 из 1");

    const board = decide(snap({ cfg: config({}, { maxAgents: 1 }), tasks: [task("PLG-5", { status: "in_progress" }), task("PLG-6")], openRuns: [r], live }));
    expect(reasonOf(board, "PLG-6")).toBe("лимит доски: агентов 1 из 1 (maxAgents)");

    const day = decide(snap({ cfg: config({ limits: { launchesPerDay: 1 } }), tasks: [task("PLG-6"), task("PLG-7")], runsToday: [run({ role: "executor", taskId: "t-PLG-9", endedAt: iso(MIN) })] }));
    expect(reasonOf(day, "PLG-6")).toBe("лимит запусков за сутки: 1 исчерпан");
    expect(reasonOf(day, "PLG-7")).toBe("лимит запусков за сутки: 1 исчерпан");
  });

  it("Todo the queue does not take: another task, a time, the task's day limit", () => {
    const actions = decide(
      snap({
        cfg: config({ limits: { runsPerTaskPerDay: 1 } }),
        tasks: [
          task("PLG-12", { labels: ["waiting"], blocks: { open: [{ taskId: "t-PLG-11", key: "PLG-11", status: "todo" }], lastResolution: null, resolvedAt: null } }),
          task("PLG-13", { labels: ["waiting"], wait: { until: "2026-12-28T09:00:00.000Z", reason: "сутки наблюдения" } }),
          task("PLG-14"),
          task("PLG-11", { status: "backlog" }),
        ],
        runsToday: [run({ role: "executor", taskId: "t-PLG-14", presetName: "Dev", endedAt: iso(5 * MIN), outcome: "reported" })],
      }),
    );
    const out = waitsOf(actions).filter((w) => !w.queued);
    expect(out.find((w) => w.key === "PLG-12")!.reason).toBe("ждёт PLG-11");
    expect(out.find((w) => w.key === "PLG-13")!.reason).toMatch(/^ждёт до \d\d:\d\d — сутки наблюдения$/);
    expect(out.find((w) => w.key === "PLG-14")!.reason).toMatch(/^до завтра — запусков исполнителя сегодня 1 из 1$/);
    expect(of(actions, "summary")[0]!.queued).toBe(0);
  });

  it("relay status prints a line per task under «В очереди», then the ones out of the queue", () => {
    expect(
      waitsText([
        { key: "SRC-16", kind: "executor", reason: "общая папка SRC — работает SRC-18", queued: true },
        { key: "PLG-9", kind: "reviewer", reason: "лимит проекта PLG: занято 1 из 1", queued: true },
        { key: "PLG-12", kind: "executor", reason: "ждёт PLG-11", queued: false },
      ]),
    ).toEqual([
      "  SRC-16 — общая папка SRC — работает SRC-18",
      "  PLG-9 (проверка) — лимит проекта PLG: занято 1 из 1",
      "Ждут вне очереди: 1",
      "  PLG-12 — ждёт PLG-11",
    ]);
    expect(waitsText([])).toEqual([]);
  });
});
