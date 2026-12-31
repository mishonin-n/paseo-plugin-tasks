// Fork tests (FORK.md): a task In Progress that nobody works on any more (PLG-110, 27–28.12).
// DST-47: the executor's run had closed at 10:21 («Ждёт DST-45»); the product's comment woke the old
// session at 14:06, which took the task In Progress outside any run; it and its ZeroSub continuation
// stopped on their providers' limits and were closed by 15:38. The task stood In Progress with nobody
// alive until the director moved it by hand at 04:02 the next morning. In the pure decider here; the
// actions carried out are in test/relay-flow.test.ts, scenario «PLG-110».
//
// Only what the relay had before is imported at the top, so that this file also loads on the code
// before the fix and its tests fail on what that code decided.
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import type { RelayRun, ResumeRow } from "../server/relay/state";

// 27.12, 15:50 UTC: the sessions of DST-47 have been closed for 12 minutes.
const NOW = Date.parse("2026-12-27T15:50:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const CREDIT = "Credit balance is too low · Add funds: clau.de/add-funds";
const CODEX_LIMIT =
  "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 28th, 2026 12:04 AM.";

// One board (relay.json version 2): PLG works in its shared folder, DST in worktrees, one at a time.
function boardFile(patch: Record<string, unknown> = {}) {
  const parsed = parseRelayConfig(
    `// board\n${JSON.stringify({
      version: 2,
      id: "factory",
      mode: "live",
      projects: ["PLG", "DST"],
      homeTask: "PLG-1",
      concurrency: 3,
      maxAgents: 4,
      projectLimits: { DST: { executors: 1 } },
      presets: {
        executor: "Folder Dev",
        executorFallback: null,
        reviewers: ["Review Codex", "Review Claude"],
        handoff: "Handoff",
        byProject: { DST: { executor: "Dev", executorFallback: "Dev B" } },
      },
      timezone: "UTC", // feed times in one fixed zone, whatever the machine's (PLG-237)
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
  run({ role: "executor", taskId, workspaceId: "w-src", lastTurn: "failed", lastTurnAt: iso(3000), lastError: CREDIT, ...patch });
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

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const text = (actions: Action[], event?: string) => of(actions, "journal").filter((j) => !event || j.event === event).map((j) => j.text);
const thread = (id: string, patch: Partial<TaskView["threads"][number]> = {}) => ({ threadId: id, liveStatus: "completed", workspaceId: "w-47", presetName: "Dev", attachedAt: iso(330 * MIN), ...patch });
const resume = (taskId: string, patch: Partial<ResumeRow> = {}): ResumeRow => ({ taskId, reason: "orphan", workspaceId: "w-47", reportCommentId: "c-wip", note: null, createdAt: iso(5 * MIN), ...patch });

// DST-47 as the relay saw it at 15:50: In Progress since the old session took it at 14:06; its
// only run closed at 10:21 («Ждёт»); the session 227c14aa and its continuation 54fb6087 are closed
// (not listed by the daemon any more); the continuation's last word, unsigned (Codex over MCP), at 14:38.
const EXEC = "227c14aa-7ee2-4f0a-8ed6-a43296eef7fa";
const CONT = "54fb6087-0000-4000-8000-000000000000";
function dst47(patch: Partial<TaskView> = {}) {
  const t = task("DST-47", {
    status: "in_progress",
    threads: [thread(EXEC)],
    comments: [
      comment({ id: "c-wait", threadId: EXEC, body: "Ждёт DST-45: …", createdAt: iso(329 * MIN) }),
      comment({ kind: "system", authorName: `agent (${EXEC})`, body: `Status changed to Todo by agent (${EXEC})`, createdAt: iso(329 * MIN) }),
      comment({ kind: "system", authorName: `agent (${EXEC})`, body: `Status changed to In Progress by agent (${EXEC})`, createdAt: iso(104 * MIN) }),
      comment({ id: "c-step0", threadId: EXEC, body: "Шаг 0 сделан…", createdAt: iso(97 * MIN) }),
      comment({ id: "c-wip", kind: "user", authorName: "cli", threadId: null, body: "Промежуточный результат сохранён: ветка dst-47-google-android, WIP-коммит 09c83d7.", createdAt: iso(71 * MIN) }),
      comment({ kind: "system", authorName: "Tasks", body: "No activity for 10 minutes: nudged the agent once.", createdAt: iso(73 * MIN) }),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    ...patch,
  });
  const closedRun = run({ role: "executor", taskId: t.id, agentId: EXEC, workspaceId: "w-47", startedAt: iso(330 * MIN), endedAt: iso(329 * MIN), outcome: "waiting", lastTurn: "completed", lastTurnAt: iso(329 * MIN) });
  return { t, closedRun };
}
const history = (...runs: RelayRun[]) => {
  const out = new Map<string, RelayRun[]>();
  for (const r of runs) out.set(r.taskId, [...(out.get(r.taskId) ?? []), r]);
  return out;
};

describe("relay: a task In Progress with nobody alive (PLG-110)", () => {
  it("27.12, DST-47: the session and its ZeroSub continuation are closed — the task goes back to Todo as a continuation, with a comment and an error in the feed", () => {
    const { t, closedRun } = dst47();
    const actions = decide(snap({ tasks: [t], taskRuns: history(closedRun) }));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    expect(of(actions, "putResume").map((a) => a.resume)).toEqual([
      // The next executor reads the continuation's last word and keeps the workspace and the branch.
      { taskId: t.id, reason: "orphan", workspaceId: "w-47", reportCommentId: "c-wip", note: null },
    ]);
    // Closed agents are not listed: nothing to archive.
    expect(of(actions, "archiveAgent")).toEqual([]);
    const since = "14:39"; // the newest trace: the continuation's comment (UTC is the chain's zone here)
    expect(of(actions, "comment")).toEqual([
      expect.objectContaining({
        taskId: t.id,
        body: `Эстафета: у задачи нет живого исполнителя с ${since} — агент ${EXEC} (claude) закрыт. Задача возвращена в Todo продолжением: новый исполнитель продолжит её в том же рабочем месте и ветке, когда у провайдера будет место.`,
      }),
    ]);
    expect(text(actions, "error")).toEqual([
      `DST-47: в In Progress без живого исполнителя с ${since} — агент ${EXEC} (claude) закрыт. Возвращена в Todo продолжением; запуск — по очереди, когда у провайдера будет место.`,
    ]);
    // The queue starts it on a later pass (the snapshot still says In Progress).
    expect(of(actions, "launchExecutor")).toEqual([]);
  });

  it("the next pass: the queue carries it on as «(продолжение)» in its workspace, with the last word of the gone sessions", () => {
    const { t, closedRun } = dst47();
    const back = { ...t, status: "todo" as const };
    const actions = decide(snap({ tasks: [back], taskRuns: history(closedRun), resumes: [resume(t.id)] }));
    expect(of(actions, "launchExecutor")).toEqual([
      expect.objectContaining({ taskId: t.id, presetName: "Dev", reason: "resume", attempt: 1, resume: expect.objectContaining({ reason: "orphan", workspaceId: "w-47", reportCommentId: "c-wip" }) }),
    ]);
  });

  it("a session still in error (the limit) and its continuation in error: both named with their errors, and archived so that the duty does not wake one beside the next executor", () => {
    const { t, closedRun } = dst47();
    const a = agent(EXEC, "error", { workspaceId: "w-47", lastError: CREDIT, updatedAt: iso(30 * MIN) });
    const b = agent(CONT, "error", { provider: "codex", workspaceId: "w-47", continuedFrom: EXEC, createdAt: iso(80 * MIN), lastError: CODEX_LIMIT, updatedAt: iso(12 * MIN) });
    const actions = decide(snap({ tasks: [t], taskRuns: history(closedRun), live: live(a, b) }));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    expect(of(actions, "archiveAgent").map((x) => [x.agentId, x.runId, x.taskId, x.archiveOwnWorkspace])).toEqual([
      [EXEC, null, t.id, false],
      [CONT, null, t.id, false],
    ]);
    const line = text(actions, "error")[0]!;
    // The newest trace is the continuation's error, 12 minutes ago.
    expect(line).toContain("с 15:38 —");
    expect(line).toContain(`агент ${EXEC} (claude) в ошибке — лимит провайдера: «${CREDIT}»`);
    expect(line).toContain(`агент ${CONT} (codex) в ошибке — лимит провайдера: «${CODEX_LIMIT.slice(0, 120)}»`);
  });

  it("an agent alive keeps the task: at work, waiting for a permission, idle (upstream nudges it and shows it Stopped), or a continuation of it", () => {
    const { t, closedRun } = dst47();
    const cases: LiveAgent[][] = [
      [agent(EXEC, "running")],
      [agent(EXEC, "idle")],
      [agent(EXEC, "error", { pendingPermissionIds: ["p-1"], updatedAt: iso(60 * MIN) })],
      [agent(EXEC, "error", { updatedAt: iso(60 * MIN) }), agent(CONT, "idle", { provider: "codex", continuedFrom: EXEC, updatedAt: iso(60 * MIN) })],
    ];
    for (const agents of cases) {
      const actions = decide(snap({ tasks: [t], taskRuns: history(closedRun), live: live(...agents) }));
      expect(of(actions, "setStatus")).toEqual([]);
      expect(of(actions, "putResume")).toEqual([]);
    }
  });

  it("not before the grace: ZeroSub's continuation comes within a second, a fresh error is left for it", () => {
    const { t, closedRun } = dst47();
    const fresh = agent(EXEC, "error", { lastError: CREDIT, updatedAt: iso(3 * MIN) });
    expect(of(decide(snap({ tasks: [t], taskRuns: history(closedRun), live: live(fresh) })), "setStatus")).toEqual([]);
    // Ten minutes on, nobody came: it goes back.
    expect(of(decide(snap({ now: NOW + 8 * MIN, tasks: [t], taskRuns: history(closedRun), live: live(fresh) })), "setStatus")).toEqual([expect.objectContaining({ status: "todo" })]);
  });

  it("left alone: an open run (its own rules decide), a move to In Progress by the owner or by another agent (DST-18: the director marked the umbrella task), the owner's stop, no session at all, an epic, ask-lead", () => {
    const { t, closedRun } = dst47();
    const open = run({ role: "executor", taskId: t.id, agentId: EXEC, workspaceId: "w-47", startedAt: iso(100 * MIN) });
    const byOwner = { ...t, comments: [...t.comments, comment({ kind: "system", authorName: "You", body: "Status changed to In Progress by You", createdAt: iso(20 * MIN) })] };
    const byDirector = { ...t, comments: [...t.comments, comment({ kind: "system", authorName: "agent (director-1)", body: "Status changed to In Progress by agent (director-1)", createdAt: iso(20 * MIN) })] };
    const stopped = run({ role: "executor", taskId: t.id, agentId: EXEC, startedAt: iso(100 * MIN), endedAt: iso(60 * MIN), outcome: "canceled", detail: "ход остановлен владельцем" });
    const bare = task("DST-50", { status: "in_progress", updatedAt: iso(300 * MIN) });
    const snaps: Partial<ChainSnapshot>[] = [
      { tasks: [t], openRuns: [open] },
      { tasks: [byOwner], taskRuns: history(closedRun) },
      { tasks: [byDirector], taskRuns: history(closedRun) },
      { tasks: [t], taskRuns: history(stopped) },
      { tasks: [bare] },
      { tasks: [{ ...t, labels: ["epic"] }], taskRuns: history(closedRun) },
      { tasks: [{ ...t, labels: ["ask-lead"] }], taskRuns: history(closedRun) },
    ];
    for (const patch of snaps) {
      const actions = decide(snap(patch));
      expect(of(actions, "putResume").filter((a) => a.resume.reason === "orphan")).toEqual([]);
      // The owner's stop with its session gone longer than 30 minutes is said once for the duty (PLG-246),
      // without a return: that line is the only one.
      expect(text(actions, "error").filter((l) => l.includes("без живого исполнителя") && !l.includes("остановленный владельцем"))).toEqual([]);
      if (!(patch.taskRuns?.get(t.id) ?? []).includes(stopped)) {
        expect(text(actions, "error").filter((l) => l.includes("остановленный владельцем"))).toEqual([]);
      }
    }
  });

  it("taken by its own work: a dispatch («· dispatched to …», no author), the relay, an unsigned agent — goes back", () => {
    const { t, closedRun } = dst47();
    for (const body of ["Status changed to In Progress · dispatched to Dev", "Status changed to In Progress by Эстафета", "Status changed to In Progress by cli"]) {
      const moved = { ...t, comments: [...t.comments, comment({ kind: "system", authorName: "Tasks", body, createdAt: iso(20 * MIN) })] };
      expect(of(decide(snap({ tasks: [moved], taskRuns: history(closedRun) })), "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    }
  });

  it("an idle product that answered on the task is not its executor: the task still goes back", () => {
    const { t, closedRun } = dst47();
    const product = run({ role: "product", taskId: t.id, agentId: "prod-1", startedAt: iso(80 * MIN), endedAt: iso(75 * MIN), outcome: "reported" });
    const withProduct = { ...t, threads: [...t.threads, thread("prod-1", { presetName: "Product" })] };
    const actions = decide(snap({ tasks: [withProduct], taskRuns: history(closedRun, product), live: live(agent("prod-1", "idle")) }));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
  });

  it("does not hold the project: while it stands, the next DST task is given out under the limit of one", () => {
    const { t, closedRun } = dst47();
    const next = task("DST-48");
    const actions = decide(snap({ tasks: [t, next], taskRuns: history(closedRun) }));
    expect(of(actions, "launchExecutor").map((a) => a.taskId)).toEqual([next.id]);
    expect(text(actions, "note").filter((l) => l.includes("лимит проекта"))).toEqual([]);
  });

  it("is carried on when a provider has room: every account out — it waits in Todo; an account back — the continuation starts", () => {
    const { t, closedRun } = dst47();
    const back = { ...t, status: "todo" as const };
    const base = { tasks: [back], taskRuns: history(closedRun), resumes: [resume(t.id)] };
    const out = decide(snap({ ...base, accountRoom: new Map([["claude", []], ["codex", []]]) }));
    expect(of(out, "launchExecutor")).toEqual([]);
    expect(text(out, "pause").some((l) => l.startsWith("DST-47 (исполнитель): ждёт"))).toBe(true);
    const room = decide(snap({ ...base, accountRoom: new Map([["claude", [{ label: "mishonin.t", paid: false }]], ["codex", []]]) }));
    expect(of(room, "launchExecutor")).toEqual([expect.objectContaining({ taskId: t.id, presetName: "Dev", reason: "resume", resume: expect.objectContaining({ reason: "orphan" }) })]);
  });
});
