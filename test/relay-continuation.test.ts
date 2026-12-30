// Fork tests (FORK.md): a session ZeroSub carried on in a new agent, and a project's own limit
// (PLG-94, 27.12). That day the executor of DST-46 failed on «Credit balance is too low», ZeroSub
// continued it in a new agent of the same worktree, and the relay — seeing only the failed turn —
// returned the task to Todo and started a retry into that worktree. In the pure decider here; the
// actions carried out are in test/relay-flow.test.ts, scenario «PLG-94».
//
// Only what the relay had before is imported at the top, so that this file also loads on the code
// before the fix and its tests fail on what that code decided (a bug's test falls without the fix).
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { REPORT_REQUEST } from "../server/relay/prompts";
import type { RelayRun, ResumeRow } from "../server/relay/state";
import { dayKey } from "../server/relay/time";

const NOW = Date.parse("2026-12-27T14:29:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
// The notices of 27.12 (relay_runs of DST-46 and PLG-89).
const CREDIT = "Credit balance is too low · Add funds: clau.de/add-funds";
const CRASH = "process exited with code 1";
const CODEX_LIMIT =
  "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 28th, 2026 12:04 AM.";

// One board (relay.json version 2): PLG and PRO work in their shared folder, DST in worktrees.
function boardFile(patch: Record<string, unknown> = {}) {
  const parsed = parseRelayConfig(
    `// board\n${JSON.stringify({
      version: 2,
      id: "factory",
      mode: "live",
      projects: ["PLG", "PRO", "DST"],
      homeTask: "PLG-1",
      presets: {
        executor: "Folder Dev",
        executorFallback: null,
        reviewers: ["Review Codex", "Review Claude"],
        handoff: "Handoff",
        byProject: { DST: { executor: "Dev", executorFallback: "Dev B" } },
      },
      ...patch,
    })}`,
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

function comment(patch: Partial<CommentView> & Pick<CommentView, "body">): CommentView {
  seq += 1;
  return { id: `c-${seq}`, kind: "agent", authorName: "agent", threadId: null, createdAt: iso(MIN), ...patch };
}

function run(patch: Partial<RelayRun> & Pick<RelayRun, "role" | "taskId">): RelayRun {
  seq += 1;
  return {
    id: `r-${seq}`,
    chainId: "factory",
    agentId: `a-${seq}`,
    workspaceId: `w-${seq}`,
    presetName: patch.role === "handoff" ? "Handoff" : patch.role === "reviewer" ? "Review Codex" : "Dev",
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

const agent = (id: string, status = "running", patch: Partial<LiveAgent> = {}): LiveAgent => ({
  id,
  status,
  pendingPermissionIds: [],
  provider: "claude",
  workspaceId: null,
  updatedAt: iso(MIN),
  continuedFrom: null,
  ...patch,
});

// A ZeroSub continuation of `from`: a Codex agent ZeroSub started in the same workspace, with the
// label as its only link to the task.
const carried = (from: string | null | undefined, patch: Partial<LiveAgent> = {}) =>
  agent(`c-${(seq += 1)}`, "running", { provider: "codex", continuedFrom: from, createdAt: iso(2000), workspaceId: "w-src", updatedAt: iso(1000), ...patch });

// The executor's run whose turn failed on the account's credit three seconds ago.
const failed = (taskId: string, patch: Partial<RelayRun> = {}) =>
  run({ role: "executor", taskId, workspaceId: "w-src", lastTurn: "failed", lastTurnAt: iso(20_000), lastError: CREDIT, ...patch });
const failedAgent = (r: RelayRun) => agent(r.agentId!, "error", { workspaceId: "w-src", lastError: CREDIT, updatedAt: iso(3000) });

const live = (...agents: LiveAgent[]) => new Map(agents.map((a) => [a.id, a]));

function snap(patch: Partial<ChainSnapshot> & { tasks?: TaskView[]; cfg?: RelayConfig } = {}): ChainSnapshot {
  const cfg = patch.cfg ?? boardFile();
  const tasks = patch.tasks ?? [];
  const h = patch.home === undefined ? tasks.find((t) => t.key === "PLG-1") ?? task("PLG-1", { status: "backlog", title: "Home" }) : patch.home;
  const all = h && !tasks.some((t) => t.id === h.id) ? [...tasks, h] : tasks;
  return {
    now: NOW,
    config: cfg,
    chain: cfg.chains[0] as ChainConfig,
    state: { chainId: "factory", asleepSince: null, firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: null, ownerSeen: "2026-01-01T00:00:00.000Z", paused: null, pausedAt: null, pausedBy: null },
    home: h,
    live: new Map(),
    openRuns: [],
    runsToday: [],
    taskRuns: new Map(),
    resumes: [],
    unhandedReports: [],
    boardWorkingElsewhere: 0,
    planMtime: null,
    inboxTriaged: new Set(),
    presets: [
      { id: "p-dev", name: "Dev", providerId: "claude", fallbackPresetIds: ["p-dev-b"], environmentKind: "new-worktree" },
      { id: "p-dev-b", name: "Dev B", providerId: "codex", fallbackPresetIds: [], environmentKind: "new-worktree" },
      { id: "p-folder", name: "Folder Dev", providerId: "claude", fallbackPresetIds: [], environmentKind: "project-default" },
      { id: "p-rc", name: "Review Codex", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-rl", name: "Review Claude", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-h", name: "Handoff", providerId: "claude", fallbackPresetIds: [] },
    ],
    reviewHeads: new Map(),
    dryRun: false,
    ...patch,
    tasks: all,
  } as ChainSnapshot;
}

// «агент <id> (codex)»: the whole id, so the agent can be found (continuation.ts agentLabel).
const agentLabel = (b: LiveAgent) => `агент ${b.id} (${b.provider!.split("/")[0]})`;
// How many may work in a project (config.ts projectLimit), as the decider reads it.
const projectLimit = (cfg: RelayConfig, prefix: string) =>
  (Object.entries((cfg.chains[0] as ChainConfig).projectLimits ?? {}).find(([key]) => key.toUpperCase() === prefix.toUpperCase())?.[1] as { executors: number } | undefined)?.executors ?? null;

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const summaryOf = (actions: Action[]) => of(actions, "summary")[0]!;
const text = (actions: Action[], event?: string) => of(actions, "journal").filter((j) => !event || j.event === event).map((j) => j.text);

// The continuation's own run, as act writes it after adoptContinuation.
const continuationRun = (ofRun: RelayRun, b: LiveAgent, patch: Partial<RelayRun> = {}): RelayRun =>
  ({ ...ofRun, id: `r-of-${ofRun.id}`, agentId: b.id, provider: "codex", reason: `continuation:${ofRun.id}`, lastTurn: null, lastTurnAt: null, lastError: null, ...patch });
const attached = (b: LiveAgent) => ({ threadId: b.id, liveStatus: "working", workspaceId: b.workspaceId, presetName: null, attachedAt: iso(2000) });

describe("continuation.ts: who carries whose session on", () => {
  it("reads the label forward: a continuation, and that one's when it ran out too", async () => {
    const { continuationsOf, continuationOf } = await import("../server/relay/continuation");
    const a = agent("a", "error");
    const b = carried("a", { createdAt: iso(5000), status: "error" });
    const c = carried(b.id, { createdAt: iso(1000) });
    expect(continuationsOf(live(a, b, c), "a").map((x) => x.id)).toEqual([b.id, c.id]);
    expect(continuationsOf(live(a, b, c), b.id).map((x) => x.id)).toEqual([c.id]);
    expect(continuationsOf(live(a, b, c), c.id)).toEqual([]);
    // Not this session: the label names another agent, or there is none.
    expect(continuationsOf(live(a, agent("x", "running"), carried("someone-else")), "a")).toEqual([]);
    expect(continuationsOf(live(a), null)).toEqual([]);
    // A loop in the labels (bad data) is walked once, not forever.
    expect(continuationsOf(live(agent("p", "running", { continuedFrom: "q" }), agent("q", "running", { continuedFrom: "p" })), "p").map((x) => x.id)).toEqual(["q"]);
  });

  it("the one at work stands for the session, else the newest", async () => {
    const { continuationOf } = await import("../server/relay/continuation");
    const b = carried("a", { createdAt: iso(5000), status: "error" });
    const c = carried(b.id, { createdAt: iso(1000) });
    expect(continuationOf(live(b, c), "a")?.id).toBe(c.id);
    const idle = carried("a", { status: "idle", createdAt: iso(1000) });
    expect(continuationOf(live(idle, b), "a")?.id).toBe(idle.id); // nobody at work: the newest
    expect(continuationOf(live(agent("a", "error")), "a")).toBeNull();
  });

  it("turn facts read from the agent; a whole id for the feed", async () => {
    const { agentLabel: label, isAtWork, turnOf } = await import("../server/relay/continuation");
    const working = carried("a");
    const idle = carried("a", { status: "idle", updatedAt: iso(7000) });
    const errored = carried("a", { status: "error", lastError: CODEX_LIMIT, updatedAt: iso(9000) });
    const asking = carried("a", { status: "idle", pendingPermissionIds: ["p-1"] });
    for (const a of [working, asking]) expect(isAtWork(a)).toBe(true);
    expect(isAtWork(idle)).toBe(false);
    expect(turnOf(working)).toBeNull();
    expect(turnOf(idle)).toEqual({ lastTurn: "completed", lastTurnAt: iso(7000), lastError: null });
    expect(turnOf(errored)).toEqual({ lastTurn: "failed", lastTurnAt: iso(9000), lastError: CODEX_LIMIT });
    expect(label(errored)).toBe(`агент ${errored.id} (codex)`);
    expect(label(agent("x", "running", { provider: "zai/glm-5.4" }))).toBe("агент x (zai)");
  });
});

describe("relay: a session ZeroSub carried on (PLG-94)", () => {
  it("27.12, DST-46: the turn failed on the account's credit and ZeroSub carried the session on — the run closes failed, the continuation gets a run; no Todo, no retry", () => {
    const r = failed("t-DST-46");
    const t = task("DST-46", { status: "in_progress" });
    const b = carried(r.agentId, { workspaceId: r.workspaceId });
    const actions = decide(snap({ tasks: [t], openRuns: [r], live: live(failedAgent(r), b) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed", detail: CREDIT })]);
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ taskId: t.id, agentId: b.id, ofRunId: r.id, attempt: 1, presetName: "Dev", workspaceId: "w-src", turn: null })]);
    expect(of(actions, "setStatus")).toEqual([]);
    expect(of(actions, "putResume")).toEqual([]);
    expect(of(actions, "launchExecutor")).toEqual([]);
    expect(summaryOf(actions).working).toBe(1);
  });

  it("without a continuation it is as before: the failed turn returns the task to Todo with a retry", () => {
    const r = failed("t-DST-46");
    const t = task("DST-46", { status: "in_progress" });
    // Another agent at work in the same workspace is nobody's continuation without the label.
    const stranger = agent("stranger", "running", { provider: "codex", workspaceId: "w-src" });
    const actions = decide(snap({ tasks: [t], openRuns: [r], live: live(failedAgent(r), stranger) }));
    expect(of(actions, "adoptContinuation")).toEqual([]);
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    expect(of(actions, "putResume")[0]!.resume).toMatchObject({ taskId: t.id, reason: "retry", workspaceId: "w-src", note: CREDIT });
  });

  it("while the continuation works it is the executor: a slot of the chain, its task busy, the project's shared folder taken", () => {
    // An ordinary crash, not a provider's limit: the choice of presets is not held by a limit here.
    const crash = (key: string, patch: Partial<RelayRun> = {}) => {
      const r = failed(`t-${key}`, { lastError: CRASH, ...patch });
      return { r, a: agent(r.agentId!, "error", { workspaceId: "w-src", lastError: CRASH, updatedAt: iso(3000) }) };
    };
    const { r, a } = crash("DST-46");
    const t = task("DST-46", { status: "in_progress" });
    const b = carried(r.agentId, { workspaceId: r.workspaceId });
    const others = [task("DST-47"), task("PLG-5"), task("PRO-2")];
    // DST works in worktrees and has no limit of its own: the next DST task starts, as before.
    const wide = { ...boardFile(), maxAgents: 9, chains: [{ ...(boardFile().chains[0] as ChainConfig), concurrency: 9 }] } as RelayConfig;
    const asToday = decide(snap({ cfg: wide, tasks: [t, ...others], openRuns: [r], live: live(a, b) }));
    expect(of(asToday, "launchExecutor").map((a) => a.taskId)).toEqual(["t-DST-47", "t-PLG-5", "t-PRO-2"]);

    // concurrency 1: the continuation holds the only slot, whatever the project of the next task.
    const narrow = { ...boardFile(), chains: [{ ...(boardFile().chains[0] as ChainConfig), concurrency: 1 }] } as RelayConfig;
    const one = decide(snap({ cfg: narrow, tasks: [t, ...others], openRuns: [r], live: live(a, b) }));
    expect(of(one, "launchExecutor")).toEqual([]);
    expect(summaryOf(one).working).toBe(1);

    // A project in a shared folder: the continuation writes there, the next executor of the project waits.
    const plg = crash("PLG-5", { presetName: "Folder Dev" });
    const c = carried(plg.r.agentId, { workspaceId: plg.r.workspaceId });
    const folder = decide(snap({ cfg: wide, tasks: [task("PLG-5", { status: "in_progress" }), task("PLG-6"), task("PRO-2")], openRuns: [plg.r], live: live(plg.a, c) }));
    expect(of(folder, "launchExecutor").map((x) => x.taskId)).toEqual(["t-PRO-2"]); // the other folder is free
    expect(text(folder).some((line) => line.startsWith("PLG: работа в общей папке проекта, PLG-6 ждёт"))).toBe(true);
  });

  it("the next pass: the continuation's run is open, the task is left alone", () => {
    const r = failed("t-DST-46");
    const t = task("DST-46", { status: "in_progress", threads: [] });
    const b = carried(r.agentId, { workspaceId: r.workspaceId });
    const run2 = continuationRun(r, b);
    const actions = decide(snap({ tasks: [{ ...t, threads: [attached(b)] }], openRuns: [run2], taskRuns: new Map([[t.id, [{ ...r, endedAt: iso(2000), outcome: "failed" }]]]), live: live(b) }));
    expect(of(actions, "closeRun")).toEqual([]);
    expect(of(actions, "adoptContinuation")).toEqual([]);
    expect(of(actions, "launchExecutor")).toEqual([]);
    expect(summaryOf(actions).working).toBe(1);
    // A permission request of the continuation is waited for, like the executor's.
    const asking = decide(snap({ tasks: [t], openRuns: [run2], live: live({ ...b, status: "idle", pendingPermissionIds: ["p-9"] }) }));
    expect(of(asking, "closeRun")).toEqual([]);
    expect(of(asking, "journal").some((j) => j.text.includes("ждёт разрешения"))).toBe(true);
  });

  it("the continuation reported: In Review with its comment — the run closes with that report, the check goes to another provider than the continuation's", () => {
    const r = failed("t-DST-46");
    const b = carried(r.agentId, { workspaceId: r.workspaceId, status: "idle" });
    const run2 = continuationRun(r, b);
    const report = comment({ kind: "agent", threadId: b.id, createdAt: iso(MIN), body: "Сделано.\nПредлагаю следующим: DST-47 — следующий шаг" });
    const t = task("DST-46", { status: "in_review", threads: [attached(b)], comments: [report] });
    const closed = decide(snap({ tasks: [t], openRuns: [run2], live: live(b) }));
    expect(of(closed, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "reported", reportCommentId: report.id, suggestion: "DST-47 — следующий шаг" })]);
    expect(of(closed, "setStatus")).toEqual([]); // In Progress and In Review are different agents
    const checked = decide(snap({ tasks: [t], taskRuns: new Map([[t.id, [{ ...run2, endedAt: iso(30_000), outcome: "reported", reportCommentId: report.id }]]]), live: live(b) }));
    expect(of(checked, "launchReviewer")).toEqual([expect.objectContaining({ taskId: t.id, presetName: "Review Claude", reportCommentId: report.id })]);
  });

  it("the continuation failed too: the usual way — Todo with its retry, once; a refusal for a limit is no failure of the task", () => {
    const r = failed("t-DST-46");
    const b = carried(r.agentId, { workspaceId: r.workspaceId, status: "error", lastError: CODEX_LIMIT });
    const run2 = continuationRun(r, b, { attempt: 2, lastTurn: "failed", lastTurnAt: iso(20_000), lastError: CODEX_LIMIT });
    const t = task("DST-46", { status: "in_progress", threads: [attached(b)] });
    const actions = decide(snap({ tasks: [t], openRuns: [run2], live: live(b) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "failed", detail: CODEX_LIMIT })]);
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    expect(of(actions, "putResume")[0]!.resume).toMatchObject({ taskId: t.id, reason: "retry", workspaceId: "w-src", note: CODEX_LIMIT });
    expect(of(actions, "journal").some((j) => j.onceKey?.startsWith("two-failures:"))).toBe(false);
  });

  it("the continuation ended its turn without a status: after the grace one «отчитайся» goes to it, not to the agent that failed", () => {
    const r = failed("t-DST-46");
    const b = carried(r.agentId, { workspaceId: r.workspaceId, status: "idle" });
    const run2 = continuationRun(r, b, { lastTurn: "completed", lastTurnAt: iso(3 * MIN) });
    const t = task("DST-46", { status: "in_progress", threads: [attached(b)] });
    const actions = decide(snap({ tasks: [t], openRuns: [run2], live: live(failedAgent(r), b) }));
    expect(of(actions, "send")).toEqual([expect.objectContaining({ agentId: b.id, text: REPORT_REQUEST, nudgeTaskId: t.id })]);
  });

  it("a continuation seen only after its turn ended still gets the report request: the run starts with what the agent did", () => {
    const r = failed("t-DST-46");
    const t = task("DST-46", { status: "in_progress" });
    const idle = carried(r.agentId, { workspaceId: r.workspaceId, status: "idle", updatedAt: iso(4 * MIN) });
    expect(of(decide(snap({ tasks: [t], openRuns: [r], live: live(failedAgent(r), idle) })), "adoptContinuation")[0]!.turn).toEqual({ lastTurn: "completed", lastTurnAt: iso(4 * MIN), lastError: null });
    const errored = carried(r.agentId, { workspaceId: r.workspaceId, status: "error", lastError: CODEX_LIMIT, updatedAt: iso(4 * MIN) });
    expect(of(decide(snap({ tasks: [t], openRuns: [r], live: live(failedAgent(r), errored) })), "adoptContinuation")[0]!.turn).toEqual({ lastTurn: "failed", lastTurnAt: iso(4 * MIN), lastError: CODEX_LIMIT });
  });

  it("a continuation of a continuation: the newest at work stands for the session", () => {
    const r = failed("t-DST-46");
    const t = task("DST-46", { status: "in_progress" });
    const b = carried(r.agentId, { status: "error", lastError: CODEX_LIMIT, createdAt: iso(6000) });
    const c = carried(b.id, { createdAt: iso(1000) });
    const actions = decide(snap({ tasks: [t], openRuns: [r], live: live(failedAgent(r), b, c) }));
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ taskId: t.id, agentId: c.id, ofRunId: r.id })]);
    expect(summaryOf(actions).working).toBe(1);
  });

  it("the owner's stop is the owner's: a canceled turn is not carried on", () => {
    const r = failed("t-DST-46", { lastTurn: "canceled", lastError: null });
    const t = task("DST-46", { status: "in_progress" });
    const b = carried(r.agentId, { workspaceId: r.workspaceId });
    const actions = decide(snap({ tasks: [t], openRuns: [r], live: live(agent(r.agentId!, "idle"), b) }));
    expect(of(actions, "closeRun")[0]!.outcome).toBe("canceled");
    expect(of(actions, "adoptContinuation")).toEqual([]);
  });

  it("the pass came before the continuation: the run is closed, the task in Todo with its retry — the continuation gets a run and the task its place back", () => {
    const r = { ...failed("t-DST-46"), endedAt: iso(4000), outcome: "failed" as const, detail: CREDIT };
    const t = task("DST-46");
    const b = carried(r.agentId, { workspaceId: r.workspaceId, createdAt: iso(3000) });
    const resume: ResumeRow = { taskId: t.id, reason: "retry", workspaceId: "w-src", reportCommentId: null, note: CREDIT, createdAt: iso(3900) };
    const seen = () => snap({ tasks: [t], taskRuns: new Map([[t.id, [r]]]), runsToday: [r], resumes: [resume], live: live(b) });
    const actions = decide(seen());
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ taskId: t.id, agentId: b.id, ofRunId: r.id, attempt: 1, back: true })]);
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "in_progress" })]);
    expect(of(actions, "launchExecutor")).toEqual([]); // the retry that waited is not started
    expect(summaryOf(actions).working).toBe(1);
    // The same after act: the continuation's run is open, the task In Progress — nothing left to do.
    const run2 = continuationRun(r, b);
    const after = decide(snap({ tasks: [{ ...t, status: "in_progress", threads: [attached(b)] }], openRuns: [run2], taskRuns: new Map([[t.id, [r]]]), runsToday: [r], live: live(b) }));
    expect(of(after, "closeRun")).toEqual([]);
    expect(of(after, "launchExecutor")).toEqual([]);

    // A task waiting for people keeps its status: the labels keep the queue away.
    const held = decide({ ...seen(), tasks: [{ ...t, labels: ["question"] }] });
    expect(of(held, "adoptContinuation")).toHaveLength(1);
    expect(of(held, "setStatus")).toEqual([]);

    // A continuation that failed before it was seen is no work: the retry goes as before.
    const dead = carried(r.agentId, { workspaceId: r.workspaceId, status: "error", lastError: CODEX_LIMIT });
    const retried = decide({ ...seen(), live: live(dead) });
    expect(of(retried, "adoptContinuation")).toEqual([]);
    expect(of(retried, "launchExecutor")).toEqual([expect.objectContaining({ taskId: t.id, reason: "retry", attempt: 2 })]);
  });

  it("a continuation beside the retry the relay started is two agents in one folder: counted at work, said once, nothing new starts", () => {
    const r = { ...failed("t-DST-46"), endedAt: iso(50 * MIN), outcome: "failed" as const, detail: CREDIT };
    const retry = run({ role: "executor", taskId: "t-DST-46", attempt: 2, workspaceId: "w-src", startedAt: iso(40 * MIN) });
    const t = task("DST-46", { status: "in_progress" });
    const b = carried(r.agentId, { workspaceId: "w-src", createdAt: iso(30 * MIN) });
    const s = () => snap({ tasks: [t], openRuns: [retry], taskRuns: new Map([[t.id, [r]]]), live: live(agent(retry.agentId!, "running", { provider: "codex", workspaceId: "w-src" }), b) });
    const actions = decide(s());
    expect(of(actions, "adoptContinuation")).toEqual([]);
    expect(of(actions, "closeRun")).toEqual([]);
    expect(summaryOf(actions).working).toBe(2);
    expect(of(actions, "journal").filter((j) => j.onceKey === `stray:${b.id}`)).toEqual([
      expect.objectContaining({ event: "error", taskId: t.id, text: `${t.key}: продолжение сбойной сессии (${agentLabel(b)}) работает вместе с исполнителем эстафеты — два агента в одном рабочем месте; нового запуска нет.` }),
    ]);
  });

  it("a continuation that gets no run is one agent: said and counted once, also when it hangs under two runs", () => {
    // A failed, ZeroSub carried it on in B (the relay gave B a run, B reported), ZeroSub carried B on in C
    // while the task is In Review: no run for C, but it is at work there.
    const first = { ...failed("t-DST-46"), endedAt: iso(30 * MIN), outcome: "failed" as const, detail: CREDIT };
    const b = carried(first.agentId, { workspaceId: "w-src", status: "idle", createdAt: iso(29 * MIN) });
    const second = { ...continuationRun(first, b), endedAt: iso(MIN), outcome: "reported" as const };
    const c = carried(b.id, { workspaceId: "w-src", createdAt: iso(30_000) });
    const t = task("DST-46", { status: "in_review", threads: [attached(b)] });
    const actions = decide(snap({ tasks: [t], taskRuns: new Map([[t.id, [first, second]]]), live: live(b, c) }));
    expect(of(actions, "adoptContinuation")).toEqual([]);
    expect(summaryOf(actions).working).toBe(1);
    expect(of(actions, "journal").filter((j) => j.onceKey === `stray:${c.id}`)).toEqual([
      expect.objectContaining({
        event: "note",
        text: `${t.key}: продолжение сбойной сессии (${agentLabel(c)}) работает, а задача в статусе In Review — считаю работой по задаче, ничего не запускаю.`,
      }),
    ]);
  });
});

describe("relay: a project's own limit (relay.json projectLimits, PLG-94)", () => {
  const limited = (executors: number, patch: Record<string, unknown> = {}) => boardFile({ projectLimits: { DST: { executors } }, ...patch });
  const wide = (cfg: RelayConfig) => ({ ...cfg, maxAgents: 9, chains: [{ ...(cfg.chains[0] as ChainConfig), concurrency: 9 }] }) as RelayConfig;

  it("is read from relay.json by project, whatever the case of the key; 0 and a missing number are mistakes", () => {
    const cfg = limited(1);
    expect((cfg.chains[0] as ChainConfig).projectLimits).toEqual({ DST: { executors: 1 } });
    expect(projectLimit(cfg, "dst")).toBe(1);
    expect(projectLimit(cfg, "PLG")).toBeNull();
    expect((boardFile().chains[0] as ChainConfig).projectLimits).toEqual({});
    // A limit of 0 or none at all is a mistake in the file: the relay says so and pauses.
    const broken = (projectLimits: unknown) =>
      parseRelayConfig(JSON.stringify({ version: 2, homeTask: "PLG-1", presets: { executor: "Folder Dev", handoff: "Handoff" }, projectLimits }));
    expect(broken({ DST: { executors: 0 } }).status).toBe("invalid");
    expect(broken({ DST: {} }).status).toBe("invalid");
    // The old one-chain format has the same setting.
    const old = parseRelayConfig(
      JSON.stringify({ version: 1, chains: [{ id: "c", projects: ["DST"], homeTask: "DST-1", handoff: { preset: "H" }, executors: { DST: { preset: "P" } }, projectLimits: { dst: { executors: 2 } } }] }),
    );
    if (old.status !== "ok") throw new Error(old.status === "invalid" ? old.error : "missing");
    expect(projectLimit(old.config, "DST")).toBe(2);
  });

  it("DST with worktrees, limit 1: one agent at a time — the next task waits, other projects do not", () => {
    const cfg = limited(1);
    const tasks = [task("DST-7"), task("DST-8"), task("PLG-5"), task("PRO-2")];
    const actions = decide(snap({ cfg: wide(cfg), tasks }));
    expect(of(actions, "launchExecutor").map((a) => a.taskId)).toEqual(["t-DST-7", "t-PLG-5", "t-PRO-2"]);
    expect(of(actions, "journal").filter((j) => j.onceKey?.startsWith("hold:project-limit:"))).toEqual([
      expect.objectContaining({ event: "note", taskId: "t-DST-8", text: "DST: DST-8 ждёт — лимит проекта, занято 1 из 1.", onceKey: "hold:project-limit:t-DST-8:none" }),
    ]);
    // Without the limit DST starts both, as before.
    expect(of(decide(snap({ cfg: wide(boardFile()), tasks })), "launchExecutor").map((a) => a.taskId)).toEqual(["t-DST-7", "t-DST-8", "t-PLG-5", "t-PRO-2"]);
  });

  it("PLG-156: limit 1, two Todo of DST: the second waits, its feed line names the task and «занято 1 из 1» — once per task and reason, not every pass", () => {
    const cfg = wide(limited(1));
    // An executor of DST-7 at work: DST-8 and DST-9 wait, each named in its own line.
    const r = run({ role: "executor", taskId: "t-DST-7" });
    const pass = (patch: Partial<ChainSnapshot> = {}) =>
      decide(snap({ cfg, tasks: [task("DST-7", { status: "in_progress" }), task("DST-8"), task("DST-9")], openRuns: [r], live: live(agent(r.agentId!)), ...patch }));
    const holds = (actions: ReturnType<typeof decide>) => of(actions, "journal").filter((j) => j.onceKey?.startsWith("hold:project-limit:"));
    const first = pass();
    expect(of(first, "launchExecutor")).toEqual([]);
    expect(holds(first).map((j) => [j.taskId, j.text, j.event])).toEqual([
      ["t-DST-8", "DST: DST-8 ждёт — лимит проекта, занято 1 из 1.", "note"],
      ["t-DST-9", "DST: DST-9 ждёт — лимит проекта, занято 1 из 1.", "note"],
    ]);
    // The next pass holds them again with the same keys: the feed (relay_once) says it once.
    expect(holds(pass()).map((j) => j.onceKey)).toEqual(holds(first).map((j) => j.onceKey));
    // A day later, the same wait: still the same key — not a line a day.
    expect(holds(pass({ now: NOW + 24 * 60 * MIN })).map((j) => j.onceKey)).toEqual(holds(first).map((j) => j.onceKey));
    // DST-8 ran since (its executor was sent back) and waits again: a new wait, a new line.
    const before = run({ role: "executor", taskId: "t-DST-8", startedAt: iso(90 * MIN), endedAt: iso(60 * MIN), outcome: "reported" });
    const again = holds(pass({ taskRuns: new Map([["t-DST-8", [before]]]) }));
    expect(again.find((j) => j.taskId === "t-DST-8")!.onceKey).toBe(`hold:project-limit:t-DST-8:${before.id}`);
    expect(again.find((j) => j.taskId === "t-DST-9")!.onceKey).toBe("hold:project-limit:t-DST-9:none");
  });

  it("limit 2: two at a time, the third waits; an urgent bug waits too — the dev server and the test run are one set", () => {
    const cfg = wide(limited(2));
    const tasks = [task("DST-7"), task("DST-8"), task("DST-9")];
    const two = decide(snap({ cfg, tasks }));
    expect(of(two, "launchExecutor").map((a) => a.taskId)).toEqual(["t-DST-7", "t-DST-8"]);
    expect(text(two)).toContain("DST: DST-9 ждёт — лимит проекта, занято 2 из 2."); // this pass's launches count

    // Limit 1, an executor at work: an urgent bug goes over concurrency and maxAgents, not over the project.
    const r = run({ role: "executor", taskId: "t-DST-46" });
    const urgent = decide(snap({ cfg: wide(limited(1)), tasks: [task("DST-46", { status: "in_progress" }), task("DST-9", { labels: ["urgent", "bug"] })], openRuns: [r], live: live(agent(r.agentId!)) }));
    expect(of(urgent, "launchExecutor")).toEqual([]);
    expect(summaryOf(urgent).blocked).toEqual([]); // not the board's limit: the project's own
    expect(text(urgent).some((line) => line === "DST: DST-9 ждёт — лимит проекта, занято 1 из 1.")).toBe(true);
  });

  it("an executor at work holds the project for the next executor, whatever the preset: the relay's own, one started by hand, a ZeroSub continuation", () => {
    const cfg = wide(limited(1));
    // The relay's executor.
    const r = run({ role: "executor", taskId: "t-DST-46" });
    const mine = decide(snap({ cfg, tasks: [task("DST-46", { status: "in_progress" }), task("DST-47")], openRuns: [r], live: live(agent(r.agentId!)) }));
    expect(of(mine, "launchExecutor")).toEqual([]);
    expect(text(mine).some((line) => line === "DST: DST-47 ждёт — лимит проекта, занято 1 из 1.")).toBe(true);

    // Started by hand on a DST task.
    const byHand = task("DST-46", { status: "in_progress", threads: [{ threadId: "h1", liveStatus: "running", workspaceId: null, presetName: null, attachedAt: iso(MIN) }] });
    expect(of(decide(snap({ cfg, tasks: [byHand, task("DST-47")], live: live(agent("h1")) })), "launchExecutor")).toEqual([]);

    // A ZeroSub continuation seen in this pass.
    const f = failed("t-DST-46");
    const b = carried(f.agentId, { workspaceId: f.workspaceId });
    const cont = decide(snap({ cfg, tasks: [task("DST-46", { status: "in_progress" }), task("DST-47")], openRuns: [f], live: live(failedAgent(f), b) }));
    expect(of(cont, "launchExecutor")).toEqual([]);
    expect(of(cont, "adoptContinuation")).toHaveLength(1);
    expect(text(cont).some((line) => line === "DST: DST-47 ждёт — лимит проекта, занято 1 из 1.")).toBe(true);
  });

  it("a reviewer holds the project too: the check runs the same build and tests", () => {
    const cfg = wide(limited(1));
    const reviewed = task("DST-46", { status: "in_review", comments: [comment({ kind: "system", body: "Status changed to In Review by agent (a-x)", createdAt: iso(50 * MIN) })] });
    const review = run({ role: "reviewer", taskId: "t-DST-46" });
    const during = decide(snap({ cfg, tasks: [reviewed, task("DST-47")], openRuns: [review], live: live(agent(review.agentId!, "running", { provider: "codex" })) }));
    expect(of(during, "launchExecutor")).toEqual([]);
    // An executor at work: the check of the project waits for it.
    const r = run({ role: "executor", taskId: "t-DST-47" });
    const next = decide(snap({ cfg, tasks: [reviewed, task("DST-47", { status: "in_progress" })], openRuns: [r], live: live(agent(r.agentId!)) }));
    expect(of(next, "launchReviewer")).toEqual([]);
    expect(of(next, "journal").some((j) => j.onceKey?.startsWith("hold:project-limit:t-DST-46:") && j.text === "DST: DST-46 ждёт — лимит проекта, занято 1 из 1.")).toBe(true);
    // The report came: the place is kept for the check, the next executor does not take it in this pass.
    const done = run({ role: "executor", taskId: "t-DST-46" });
    const reported = decide(snap({ cfg, tasks: [{ ...reviewed, comments: [] }, task("DST-47")], openRuns: [done], live: live(agent(done.agentId!, "idle")) }));
    expect(of(reported, "closeRun")[0]!.outcome).toBe("reported");
    expect(of(reported, "launchExecutor")).toEqual([]);
    expect(of(reported, "journal").some((j) => j.onceKey?.startsWith("hold:project-limit:t-DST-47:") && j.text === "DST: DST-47 ждёт — лимит проекта, занято 1 из 1.")).toBe(true);
    // The next pass: the check starts, the executor waits for it.
    const check = decide(snap({ cfg, tasks: [reviewed, task("DST-47")] }));
    expect(of(check, "launchReviewer").map((x) => x.taskId)).toEqual(["t-DST-46"]);
    expect(of(check, "launchExecutor")).toEqual([]);

    // The check over: the next task of the project starts in the same pass.
    const verdict = { ...reviewed, comments: [...reviewed.comments, comment({ threadId: review.agentId, body: "Вердикт: вернуть\n- тест падает" })] };
    const over = decide(snap({ cfg, tasks: [verdict, task("DST-47")], openRuns: [review], live: live(agent(review.agentId!, "idle", { provider: "codex" })) }));
    expect(of(over, "closeRun")[0]!.outcome).toBe("returned");
    expect(of(over, "launchExecutor").map((a) => a.taskId)).toEqual(["t-DST-47"]);
  });
});

// PLG-95: what PLG-94 left out. A reviewer's session ZeroSub carried on in its copy was a failed
// check to the relay: a retry started on another preset beside it, two checks of one task, and the
// continuation's verdict was read by chance. An agent of the card the relay did not start (by hand,
// the Telegram bridge) carried on by ZeroSub did not exist for the relay: no slot, no busy task, no
// writer of the shared folder — an executor of the relay could start in the same folder.
describe("relay: a reviewer's session ZeroSub carried on (PLG-95)", () => {
  // In Review since 50 minutes ago; the check started 20 minutes ago and stopped on its account's limit.
  const reviewed = (key = "DST-46", patch: Partial<TaskView> = {}) =>
    task(key, { status: "in_review", comments: [comment({ kind: "system", body: "Status changed to In Review by agent (a-x)", createdAt: iso(50 * MIN) })], ...patch });
  const failedReview = (taskId: string, patch: Partial<RelayRun> = {}) =>
    run({ role: "reviewer", taskId, workspaceId: "w-copy", headBefore: "h1", lastTurn: "failed", lastTurnAt: iso(20_000), lastError: CODEX_LIMIT, ...patch });
  const reviewerAgent = (r: RelayRun, patch: Partial<LiveAgent> = {}) =>
    agent(r.agentId!, "error", { provider: "codex", workspaceId: "w-copy", lastError: r.lastError, updatedAt: iso(3000), ...patch });
  const carriedReview = (r: RelayRun, patch: Partial<LiveAgent> = {}) => carried(r.agentId, { provider: "claude", workspaceId: "w-copy", ...patch });
  // The continuation's own run, as act writes it: a reviewer run in the same copy.
  const reviewRun = (r: RelayRun, b: LiveAgent, patch: Partial<RelayRun> = {}): RelayRun =>
    ({ ...r, id: `r-of-${r.id}`, agentId: b.id, provider: "claude", reason: `continuation:${r.id}`, startedAt: b.createdAt!, lastTurn: null, lastTurnAt: null, lastError: null, ...patch });
  const closedFailed = (r: RelayRun, msAgo: number) => ({ ...r, endedAt: iso(msAgo), outcome: "failed" as const, detail: r.lastError });

  it("the check stopped on the account's limit and ZeroSub carried it on: the run closes failed, the continuation gets a reviewer run — no second check, its copy kept", () => {
    const r = failedReview("t-DST-46");
    const t = reviewed();
    const b = carriedReview(r);
    const actions = decide(snap({ tasks: [t], openRuns: [r], live: live(reviewerAgent(r), b) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed", detail: CODEX_LIMIT })]);
    expect(of(actions, "adoptContinuation")).toEqual([
      expect.objectContaining({ role: "reviewer", taskId: t.id, agentId: b.id, ofRunId: r.id, attempt: 1, presetName: "Review Codex", workspaceId: "w-copy", turn: null }),
    ]);
    expect(of(actions, "launchReviewer")).toEqual([]);
    // The copy is the continuation's workplace: no archive of the agent and its copy.
    expect(of(actions, "archiveAgent")).toEqual([]);
    expect(of(actions, "setStatus")).toEqual([]);
    expect(summaryOf(actions).working).toBe(1);
  });

  it("without a continuation it is as before: the check failed, a retry on the next pass; on a limit the agent and its copy wait a while for ZeroSub, then go", () => {
    const r = failedReview("t-DST-46");
    const t = reviewed();
    const now = decide(snap({ tasks: [t], openRuns: [r], live: live(reviewerAgent(r)) }));
    expect(of(now, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed" })]);
    expect(of(now, "adoptContinuation")).toEqual([]);
    expect(of(now, "archiveAgent")).toEqual([]); // kept for ZeroSub
    // The next pass, a minute later: the retry starts; the agent still waits.
    const closed = closedFailed(r, MIN);
    const next = decide(snap({ tasks: [t], taskRuns: new Map([[t.id, [closed]]]), runsToday: [closed], live: live(reviewerAgent(r)) }));
    expect(of(next, "launchReviewer")).toEqual([expect.objectContaining({ taskId: t.id, attempt: 2 })]);
    expect(of(next, "archiveAgent")).toEqual([]);
    // Three minutes on and no continuation: the agent and its copy go to the archive.
    const late = { ...closed, endedAt: iso(3 * MIN) };
    const after = decide(snap({ tasks: [t], taskRuns: new Map([[t.id, [late]]]), runsToday: [late], live: live(reviewerAgent(r)) }));
    expect(of(after, "archiveAgent")).toEqual([expect.objectContaining({ runId: r.id, agentId: r.agentId, archiveOwnWorkspace: false })]);
    // A crash, not a limit: ZeroSub does not carry it on — archived at once, as before.
    const crash = failedReview("t-DST-46", { lastError: CRASH });
    expect(of(decide(snap({ tasks: [t], openRuns: [crash], live: live(reviewerAgent(crash)) })), "archiveAgent")).toEqual([expect.objectContaining({ runId: crash.id })]);
  });

  it("while the continuation checks: its run is open, no retry, the project's place is taken; its verdict closes the check the usual way", () => {
    const r = failedReview("t-DST-46");
    const b = carriedReview(r);
    const run2 = reviewRun(r, b);
    const history = new Map([[ "t-DST-46", [closedFailed(r, 2000)] ]]);
    const t = reviewed("DST-46", { threads: [attached(b)] });
    const cfg = boardFile({ projectLimits: { DST: { executors: 1 } }, maxAgents: 9 });
    const during = decide(snap({ cfg, tasks: [t, task("DST-47")], openRuns: [run2], taskRuns: history, live: live(reviewerAgent(r), b) }));
    expect(of(during, "closeRun")).toEqual([]);
    expect(of(during, "launchReviewer")).toEqual([]);
    expect(of(during, "launchExecutor")).toEqual([]); // DST holds one at a time: the check is it
    expect(summaryOf(during).working).toBe(1);

    // Its verdict, signed by its own id: accepted — Done, the continuation and its copy archived.
    const accepted = comment({ kind: "agent", threadId: b.id, createdAt: iso(1000), body: "Проверил.\nВердикт: принято" });
    const idle = { ...b, status: "idle" };
    const done = decide(snap({ tasks: [{ ...t, comments: [...t.comments, accepted] }], openRuns: [{ ...run2, lastTurn: "completed", lastTurnAt: iso(30_000) }], taskRuns: history, live: live(idle) }));
    expect(of(done, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "accepted", reportCommentId: accepted.id })]);
    expect(of(done, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "done" })]);
    expect(of(done, "archiveAgent")).toEqual([expect.objectContaining({ runId: run2.id, agentId: b.id })]);

    // A Codex continuation over MCP writes unsigned («cli»): read the same way, «вернуть» — Todo with rework.
    const returned = comment({ kind: "user", authorName: "cli", threadId: null, createdAt: iso(1000), body: "Вердикт: вернуть\n- тест падает" });
    const back = decide(snap({ tasks: [{ ...t, comments: [...t.comments, returned] }], openRuns: [{ ...run2, lastTurn: "completed", lastTurnAt: iso(30_000) }], taskRuns: history, live: live(idle) }));
    expect(of(back, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "returned" })]);
    expect(of(back, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo", addLabels: ["rework"] })]);
  });

  it("the continuation failed too: the usual way — the check failed, one retry on the next pass", () => {
    const r = failedReview("t-DST-46");
    const b = carriedReview(r, { status: "error", lastError: CRASH });
    const run2 = reviewRun(r, b, { lastTurn: "failed", lastTurnAt: iso(20_000), lastError: CRASH });
    const t = reviewed("DST-46", { threads: [attached(b)] });
    const history = [closedFailed(r, 60_000)];
    const actions = decide(snap({ tasks: [t], openRuns: [run2], taskRuns: new Map([[t.id, history]]), runsToday: history, live: live(b) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "failed", detail: CRASH })]);
    expect(of(actions, "adoptContinuation")).toEqual([]);
    const all = [...history, { ...run2, endedAt: iso(5000), outcome: "failed" as const, detail: CRASH }];
    const next = decide(snap({ tasks: [t], taskRuns: new Map([[t.id, all]]), runsToday: all, live: new Map() }));
    expect(of(next, "launchReviewer")).toEqual([expect.objectContaining({ taskId: t.id })]);
  });

  // PLG-234 (29.12 13:38:48Z, the reviewer of PLG-199): ZeroSub carries the check on in the same agent too — a new
  // turn on another account 1–3 s after the failure, no new agent. The run closed «проверяющий — failed» and the queue
  // started a second check of the task beside it.
  it("PLG-234: the check failed on the account's limit and the same agent began a new turn → the run stays open, no second check, no «проверка не удалась»", () => {
    const t = reviewed();
    for (const msAgo of [2_000, 10 * MIN]) {
      const r = failedReview("t-DST-46", { lastTurnAt: iso(msAgo), turns: 2 });
      for (const at of [reviewerAgent(r, { status: "running" }), reviewerAgent(r, { status: "idle", pendingPermissionIds: ["p-1"] })]) {
        const actions = decide(snap({ tasks: [t, reviewed("DST-47")], openRuns: [r], live: live(at), cfg: boardFile({ maxAgents: 9 }) }));
        expect(of(actions, "closeRun")).toEqual([]);
        expect(of(actions, "launchReviewer").map((a) => a.taskId)).toEqual(["t-DST-47"]); // DST-46 is checked: no second check
        expect(of(actions, "archiveAgent")).toEqual([]);
        expect(of(actions, "journal").filter((j) => j.text.includes("проверка не удалась"))).toEqual([]);
      }
    }
  });

  it("PLG-234: a pass between the failed check and the new turn waits 15 s (FAILED_TURN_SETTLE_MS); no new turn by then → the check failed, as before", () => {
    const t = reviewed();
    const r = failedReview("t-DST-46", { lastTurnAt: iso(2_000) });
    for (const agents of [[reviewerAgent(r)], [reviewerAgent(r, { status: "idle" })], []]) {
      const between = decide(snap({ tasks: [t], openRuns: [r], live: live(...agents) }));
      expect(of(between, "closeRun")).toEqual([]);
      expect(of(between, "launchReviewer")).toEqual([]);
      expect(of(between, "journal").filter((j) => j.text.includes("проверка не удалась"))).toEqual([]);
    }
    const late = failedReview("t-DST-46", { lastTurnAt: iso(16_000) });
    const dead = decide(snap({ tasks: [t], openRuns: [late], live: live(reviewerAgent(late)) }));
    expect(of(dead, "closeRun")).toEqual([expect.objectContaining({ runId: late.id, outcome: "failed", detail: CODEX_LIMIT })]);
    expect(of(dead, "journal").filter((j) => j.text.includes("проверка не удалась"))).toHaveLength(1);
  });

  it("the pass came before the continuation: the failed check is closed, the task In Review — the continuation gets the run, the queue no second check", () => {
    const r = closedFailed(failedReview("t-DST-46"), 4000);
    const t = reviewed();
    const b = carriedReview(r, { createdAt: iso(3000) });
    const seen = (agents: LiveAgent[]) => snap({ tasks: [t], taskRuns: new Map([[t.id, [r]]]), runsToday: [r], live: live(reviewerAgent(r), ...agents) });
    const actions = decide(seen([b]));
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "reviewer", taskId: t.id, agentId: b.id, ofRunId: r.id, workspaceId: "w-copy" })]);
    expect(of(actions, "launchReviewer")).toEqual([]);
    expect(of(actions, "archiveAgent")).toEqual([]);
    expect(summaryOf(actions).working).toBe(1);
    // A continuation that failed before it was seen is no check: the retry goes as before.
    const dead = carriedReview(r, { status: "error", lastError: CRASH });
    const retried = decide(seen([dead]));
    expect(of(retried, "adoptContinuation")).toEqual([]);
    expect(of(retried, "launchReviewer")).toEqual([expect.objectContaining({ taskId: t.id, attempt: 2 })]);
  });

  it("a continuation beside the retry the relay already started is two checks of one task: counted at work, said once, nothing new starts", () => {
    const r = closedFailed(failedReview("t-DST-46"), 50 * MIN);
    const retry = run({ role: "reviewer", taskId: "t-DST-46", attempt: 2, presetName: "Review Claude", provider: "claude", startedAt: iso(40 * MIN) });
    const t = reviewed();
    const b = carriedReview(r, { createdAt: iso(30 * MIN) });
    const actions = decide(snap({ tasks: [t], openRuns: [retry], taskRuns: new Map([[t.id, [r]]]), live: live(agent(retry.agentId!, "running"), b) }));
    expect(of(actions, "adoptContinuation")).toEqual([]);
    expect(of(actions, "launchReviewer")).toEqual([]);
    expect(summaryOf(actions).working).toBe(2);
    expect(of(actions, "journal").filter((j) => j.onceKey === `stray:${b.id}`)).toEqual([
      expect.objectContaining({ event: "error", taskId: t.id, text: `${t.key}: продолжение сбойной сессии (${agentLabel(b)}) работает вместе с проверяющим эстафеты — две проверки одной задачи; нового запуска нет.` }),
    ]);
  });
});

describe("relay: an agent the relay did not start, carried on by ZeroSub (PLG-95)", () => {
  // Started by hand (or by the Telegram bridge on the owner's answer) and attached to the task; it
  // stopped on its account's limit, and ZeroSub carried it on in a new agent not attached to the task.
  const byHand = (id: string, liveStatus = "error") => ({ threadId: id, liveStatus, workspaceId: "w-src", presetName: null, attachedAt: iso(30 * MIN) });
  const handAgent = (id: string) => agent(id, "error", { workspaceId: "w-src", lastError: CREDIT, updatedAt: iso(3000) });
  const wide = (cfg: RelayConfig) => ({ ...cfg, maxAgents: 9, chains: [{ ...(cfg.chains[0] as ChainConfig), concurrency: 9 }] }) as RelayConfig;

  it("its continuation is work on the task: the task is busy (no executor of the relay on it), a slot, attached to the card, said once", () => {
    const t = task("PLG-5", { threads: [byHand("h1")] });
    const b = carried("h1", { workspaceId: "w-src" });
    const actions = decide(snap({ cfg: wide(boardFile()), tasks: [t, task("PRO-2")], live: live(handAgent("h1"), b) }));
    // The task itself is not given to an executor; another project's task is.
    expect(of(actions, "launchExecutor").map((a) => a.taskId)).toEqual(["t-PRO-2"]);
    expect(of(actions, "attachContinuation")).toEqual([{ kind: "attachContinuation", taskId: t.id, agentId: b.id, ofAgentId: "h1" }]);
    expect(of(actions, "journal").filter((j) => j.onceKey === `manual-continuation:${b.id}`)).toEqual([
      expect.objectContaining({
        event: "note",
        taskId: t.id,
        text: `PLG-5: продолжение сбойной сессии — ${agentLabel(b)} продолжает агента h1, запущенного не эстафетой; считаю работой по задаче, второго исполнителя нет.`,
      }),
    ]);
    expect(summaryOf(actions).working).toBe(2); // the continuation and the PRO-2 launch
    // concurrency 1: the continuation holds the only slot.
    const narrow = { ...boardFile(), chains: [{ ...(boardFile().chains[0] as ChainConfig), concurrency: 1 }] } as RelayConfig;
    expect(of(decide(snap({ cfg: narrow, tasks: [t, task("PRO-2")], live: live(handAgent("h1"), b) })), "launchExecutor")).toEqual([]);
    // In progress by hand, the same.
    const inWork = decide(snap({ cfg: wide(boardFile()), tasks: [{ ...t, status: "in_progress" }], live: live(b) }));
    expect(of(inWork, "attachContinuation")).toHaveLength(1);
    expect(summaryOf(inWork).working).toBe(1);
  });

  it("it writes in the project's shared folder and takes a place of the project's own limit", () => {
    // PLG works in its shared folder: the next PLG executor waits, PRO does not.
    const plg = task("PLG-5", { status: "in_progress", threads: [byHand("h1")] });
    const b = carried("h1", { workspaceId: "w-src" });
    const folder = decide(snap({ cfg: wide(boardFile()), tasks: [plg, task("PLG-6"), task("PRO-2")], live: live(b) }));
    expect(of(folder, "launchExecutor").map((a) => a.taskId)).toEqual(["t-PRO-2"]);
    expect(text(folder).some((line) => line.startsWith("PLG: работа в общей папке проекта, PLG-6 ждёт"))).toBe(true);
    // DST in worktrees with its own limit 1: the next DST task waits.
    const dst = task("DST-46", { status: "in_progress", threads: [byHand("h2")] });
    const c = carried("h2", { workspaceId: "w-src" });
    const limited = decide(snap({ cfg: wide(boardFile({ projectLimits: { DST: { executors: 1 } } })), tasks: [dst, task("DST-47")], live: live(c) }));
    expect(of(limited, "launchExecutor")).toEqual([]);
    expect(text(limited).some((line) => line === "DST: DST-47 ждёт — лимит проекта, занято 1 из 1.")).toBe(true);
  });

  it("the next pass: attached, it is a session of the card — counted once, not attached again; a continuation of it in turn too", () => {
    const b = carried("h1", { workspaceId: "w-src" });
    const t = task("PLG-5", { status: "in_progress", threads: [byHand("h1"), attached(b)] });
    const actions = decide(snap({ cfg: wide(boardFile()), tasks: [t, task("PLG-6")], live: live(b) }));
    expect(of(actions, "attachContinuation")).toEqual([]);
    expect(of(actions, "launchExecutor")).toEqual([]); // PLG-6 waits for the shared folder
    expect(summaryOf(actions).working).toBe(1);
    // It ran out too and ZeroSub carried it on again: that one is the task's work as well.
    const c = carried(b.id, { workspaceId: "w-src" });
    const again = decide(snap({ cfg: wide(boardFile()), tasks: [t], live: live({ ...b, status: "error" }, c) }));
    expect(of(again, "attachContinuation")).toEqual([expect.objectContaining({ taskId: t.id, agentId: c.id })]);
    expect(summaryOf(again).working).toBe(1);
  });

  it("not at work is no work: a continuation that ended its turn is not counted; and a relay run's continuation stays its run's", () => {
    const t = task("PLG-5", { threads: [byHand("h1")] });
    const idle = carried("h1", { workspaceId: "w-src", status: "idle" });
    const actions = decide(snap({ cfg: wide(boardFile()), tasks: [t], live: live(idle) }));
    expect(of(actions, "attachContinuation")).toEqual([]);
    expect(of(actions, "launchExecutor").map((a) => a.taskId)).toEqual(["t-PLG-5"]);
    // The relay's executor is a thread of the card too: its continuation is adopted as its run (PLG-94), not attached.
    const r = failed("t-DST-46");
    const b = carried(r.agentId, { workspaceId: r.workspaceId });
    const own = decide(snap({ tasks: [task("DST-46", { status: "in_progress", threads: [byHand(r.agentId!)] })], openRuns: [r], live: live(failedAgent(r), b) }));
    expect(of(own, "adoptContinuation")).toHaveLength(1);
    expect(of(own, "attachContinuation")).toEqual([]);
    expect(summaryOf(own).working).toBe(1);
  });
});
