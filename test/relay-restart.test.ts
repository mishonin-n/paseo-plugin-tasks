// Fork tests (FORK.md): sessions closed with the daemon (PLG-140, 28–29.12).
// The daemon lives inside the Paseo desktop app: the app started again at 28.12 12:36, 29.12 01:07 and
// 01:31 (Almaty), and every agent at work was closed with it — six executors. The relay read each as
// «сессия закрыта без отчёта»: the task stood In Progress until the PLG-110 rule took it back 11–29
// minutes later; PRO-83 never came back — two idle sessions of its earlier runs stood on the card —
// and FVP-14 waited 3 h 47 min with «запусков исполнителя сегодня 3 из 3», the killed run the third.
// In the pure decider here; the restart itself with a real store is in test/relay-flow.test.ts, «PLG-140».
//
// Only what the relay had before is imported, so that this file also loads on the code before the
// fix and its tests fail on what that code decided.
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide, executorDayLimit } from "../server/relay/decide";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import type { RelayRun } from "../server/relay/state";

// 29.12 02:20 UTC (07:20 Almaty).
const NOW = Date.parse("2026-12-29T02:20:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const DAEMON = "сессия закрыта перезапуском демона";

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
    // The relay's first pass after its start, no agent of an open run alive on it (restart.ts).
    aliveAtRelayStart: new Set(),
    ...patch,
    tasks: all,
  } as ChainSnapshot;
}

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const text = (actions: Action[], event?: string) => of(actions, "journal").filter((j) => !event || j.event === event).map((j) => j.text);

const thread = (id: string, patch: Partial<TaskView["threads"][number]> = {}) => ({ threadId: id, liveStatus: "idle", workspaceId: "w-pro", presetName: "Folder Dev", attachedAt: "2026-12-28T19:51:11.503Z", ...patch });
const history = (...runs: RelayRun[]) => {
  const out = new Map<string, RelayRun[]>();
  for (const r of runs) out.set(r.taskId, [...(out.get(r.taskId) ?? []), r]);
  return out;
};
const withPro = () => boardFile({ projects: ["PLG", "DST", "PRO"] });

// PRO-83 as the relay saw it on 29.12 (UTC): the run b2ba30fc of the rework was closed with the daemon at
// 20:07:54 («сессия закрыта без отчёта»); the sessions 5d97bef1 (the question) and ca9c0d44 (the report
// the reviewer returned) of the runs before stayed on the card, idle.
const OLD = "deef8102-3c33-4632-8fa2-318a44ba545b";
const ASKED = "5d97bef1-d8b3-49f7-939d-aad0b045185d";
const PRODUCT = "42a91f08-578b-4a8f-b8eb-27990c3e44b0";
const REPORTED = "ca9c0d44-3af6-4f2c-9d64-d365ec3b804f";
const REVIEWER = "4c539b28-9058-44c7-ad42-a0206118fa8b";
const KILLED = "b2ba30fc-cc43-4ae2-8aa5-5364b0926870";
function pro83() {
  const t = task("PRO-83", {
    status: "in_progress",
    labels: ["rework"],
    updatedAt: "2026-12-28T20:02:15.945Z",
    threads: [
      thread(OLD, { liveStatus: "completed", attachedAt: "2026-12-27T01:42:06.201Z" }),
      thread(ASKED, { attachedAt: "2026-12-28T19:51:11.503Z" }),
      thread(PRODUCT, { liveStatus: "completed", presetName: "Product", attachedAt: "2026-12-28T19:52:59.641Z" }),
      thread(REPORTED, { attachedAt: "2026-12-28T19:54:29.117Z" }),
      thread(REVIEWER, { liveStatus: "completed", presetName: "Review Codex", workspaceId: "w-copy", attachedAt: "2026-12-28T19:58:46.901Z" }),
      thread(KILLED, { liveStatus: "completed", attachedAt: "2026-12-28T20:02:15.447Z" }),
    ],
    comments: [
      comment({ id: "c-report", threadId: REPORTED, body: "Готово к проверке. Правило про сабреддиты с запретом ИИ записано…", createdAt: "2026-12-28T19:58:34.047Z" }),
      comment({ id: "c-return", authorName: `agent (${REVIEWER})`, body: "Возвращаю: черновик R2 повторяет то, что в треде уже написали…", createdAt: "2026-12-28T20:02:08.420Z" }),
      comment({ kind: "system", authorName: "Эстафета", body: "Status changed to Todo by Эстафета", createdAt: "2026-12-28T20:02:11.655Z" }),
      comment({ kind: "system", authorName: "Tasks", body: "Status changed to In Progress · dispatched to Отдел · Исполнитель", createdAt: "2026-12-28T20:02:15.946Z" }),
      comment({ kind: "system", authorName: "Эстафета", body: "Эстафета: сессия исполнителя закрыта без отчёта и статуса.", createdAt: "2026-12-28T20:07:54.549Z" }),
      comment({ kind: "system", authorName: "Tasks", body: "No activity for 10 minutes, and no agent could be nudged.", createdAt: "2026-12-28T20:18:48.368Z" }),
    ],
  });
  const runs = [
    run({ role: "executor", taskId: t.id, agentId: OLD, workspaceId: "w-old", startedAt: "2026-12-27T01:42:06.201Z", endedAt: "2026-12-27T01:42:40.975Z", outcome: "reported", lastTurn: "completed" }),
    run({ role: "executor", taskId: t.id, agentId: ASKED, workspaceId: "w-pro", startedAt: "2026-12-28T19:51:11.503Z", endedAt: "2026-12-28T19:52:56.488Z", outcome: "question", lastTurn: "completed" }),
    run({ role: "product", taskId: t.id, agentId: PRODUCT, reason: `product:PRO:${t.id}`, startedAt: "2026-12-28T19:52:59.641Z", endedAt: "2026-12-28T19:54:51.750Z", outcome: "reported", lastTurn: "completed" }),
    run({ role: "executor", taskId: t.id, agentId: REPORTED, workspaceId: "w-pro", startedAt: "2026-12-28T19:54:29.117Z", endedAt: "2026-12-28T19:58:43.649Z", outcome: "reported", reportCommentId: "c-report", lastTurn: "completed" }),
    run({ role: "reviewer", taskId: t.id, agentId: REVIEWER, workspaceId: "w-copy", startedAt: "2026-12-28T19:58:46.901Z", endedAt: "2026-12-28T20:02:11.651Z", outcome: "returned", detail: "возврат 1", reportCommentId: "c-return" }),
    run({ role: "executor", taskId: t.id, agentId: KILLED, workspaceId: "w-pro", reason: "resume", startedAt: "2026-12-28T20:02:15.447Z", endedAt: "2026-12-28T20:07:54.547Z", outcome: "silent", detail: "сессия закрыта без отчёта" }),
  ];
  const agents = live(agent(ASKED, "idle", { updatedAt: "2026-12-28T19:52:53.371Z" }), agent(REPORTED, "idle", { updatedAt: "2026-12-28T19:58:40.454Z" }));
  return { t, runs, agents };
}

describe("relay: PRO-83 — idle sessions of earlier runs do not keep a task In Progress (PLG-140)", () => {
  it("the session of the current run is closed, the earlier ones idle: back to Todo as a continuation, with the reviewer's remarks, the idle ones named", () => {
    const { t, runs, agents } = pro83();
    const actions = decide(snap({ cfg: withPro(), tasks: [t], taskRuns: history(...runs), live: agents }));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    expect(of(actions, "putResume").map((a) => a.resume)).toEqual([
      // The rework's workspace; the last report of an executor; the reviewer's remarks it was working on.
      { taskId: t.id, reason: "orphan", workspaceId: "w-pro", reportCommentId: "c-report", note: "c-return" },
    ]);
    // Idle sessions are not archived: only sessions in error are.
    expect(of(actions, "archiveAgent")).toEqual([]);
    const line = text(actions, "error").find((l) => l.startsWith("PRO-83: в In Progress без живого исполнителя"))!;
    expect(line).toContain(`агент ${KILLED} (claude) закрыт`);
    expect(line).toContain(`старые сессии прошлых запусков простаивают и не в счёт: ${ASKED}, ${REPORTED}`);
    expect(of(actions, "comment").map((c) => c.body)).toEqual([
      `Эстафета: у задачи нет живого исполнителя с 2026-12-28 20:18 — агент ${OLD} (claude) закрыт; агент ${KILLED} (claude) закрыт; старые сессии прошлых запусков простаивают и не в счёт: ${ASKED}, ${REPORTED}. Задача возвращена в Todo продолжением: новый исполнитель продолжит её в том же рабочем месте и ветке, когда у провайдера будет место.`,
    ]);
  });

  it("still kept: the current run's session idle (upstream's Stopped), an earlier session at work, waiting for a permission or a hand-started thread idle", () => {
    const { t, runs, agents } = pro83();
    const hand = { ...t, threads: [...t.threads, thread("hand-1", { attachedAt: "2026-12-28T20:10:00.000Z" })] };
    const cases: [TaskView, LiveAgent[]][] = [
      [t, [...agents.values(), agent(KILLED, "idle", { updatedAt: "2026-12-28T20:07:00.000Z" })]],
      [t, [agent(ASKED, "running", { updatedAt: iso(30 * MIN) }), agent(REPORTED, "idle")]],
      [t, [agent(ASKED, "idle", { pendingPermissionIds: ["p-1"], updatedAt: iso(30 * MIN) }), agent(REPORTED, "idle")]],
      [hand, [...agents.values(), agent("hand-1", "idle", { updatedAt: iso(60 * MIN) })]],
    ];
    for (const [card, list] of cases) {
      const actions = decide(snap({ cfg: withPro(), tasks: [card], taskRuns: history(...runs), live: live(...list) }));
      expect(of(actions, "putResume")).toEqual([]);
      expect(of(actions, "setStatus")).toEqual([]);
    }
  });
});

// DST-68 as 29.12 01:31 Almaty: the executor started at 01:30:57, the app started again 37 s later.
function killedRun(patch: Partial<TaskView> = {}, runPatch: Partial<RelayRun> = {}) {
  const t = task("DST-68", { status: "in_progress", updatedAt: iso(2 * MIN), threads: [], ...patch });
  const open = run({ role: "executor", taskId: t.id, agentId: "a-68", workspaceId: "w-68", startedAt: iso(2 * MIN), ...runPatch });
  const view = { ...t, threads: [thread("a-68", { workspaceId: "w-68", presetName: "Dev", attachedAt: open.startedAt })] };
  return { t: view, open };
}
const RESTART = iso(80_000); // the relay started with the daemon 80 s ago, 37 s after the launch

describe("relay: a session closed with the daemon (PLG-140)", () => {
  it("first pass after the start: the run closes as closed with the daemon, the task goes back to Todo as a continuation in its workspace, the feed names the restart", () => {
    const { t, open } = killedRun();
    const actions = decide(snap({ tasks: [t], openRuns: [open], runsToday: [open], relayStartedAt: RESTART }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "silent", detail: DAEMON })]);
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    expect(of(actions, "putResume").map((a) => a.resume)).toEqual([{ taskId: t.id, reason: "restart", workspaceId: "w-68", reportCommentId: null, note: null }]);
    const line = text(actions, "status").find((l) => l.startsWith("DST-68:"))!;
    expect(line).toBe(`DST-68: демон перезапущен в ${RESTART.slice(11, 16)} — сессия исполнителя (агент a-68) закрыта вместе с ним. Возвращена в Todo продолжением; запуск не считается в дневной лимит задачи.`);
    expect(of(actions, "comment").map((c) => c.body)).toEqual([expect.stringContaining("Эстафета: демон перезапущен в ")]);
    // Not the old «без отчёта»: no grace, no wait for the PLG-110 rule.
    expect(of(actions, "comment").some((c) => c.body.includes("без отчёта"))).toBe(false);
  });

  it("on rework, the continuation keeps the reviewer's remarks", () => {
    const { t, open } = killedRun({ labels: ["rework"] });
    const returned = run({ role: "reviewer", taskId: t.id, startedAt: iso(30 * MIN), endedAt: iso(20 * MIN), outcome: "returned", reportCommentId: "c-remarks" });
    const actions = decide(snap({ tasks: [t], openRuns: [open], taskRuns: history(returned), relayStartedAt: RESTART }));
    expect(of(actions, "putResume").map((a) => a.resume.note)).toEqual(["c-remarks"]);
  });

  it("not a restart: a run started after the relay (closed while it runs), or no start time known — the old «закрыта без отчёта»", () => {
    for (const relayStartedAt of [iso(10 * MIN), null]) {
      const { t, open } = killedRun();
      const actions = decide(snap({ tasks: [t], openRuns: [open], relayStartedAt }));
      expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "silent", detail: "сессия закрыта без отчёта" })]);
      expect(of(actions, "putResume")).toEqual([]);
    }
  });

  // Review round 1: the relay starts again on every reload of the plugin (`paseo plugin update tasks`),
  // and agents work on through it — the deployment of this task at 07:18:46. A run opened before
  // that start whose agent closed hours later, while the relay ran, was read as closed with the daemon.
  it("an agent alive on the first pass after the start and closed later: the old «закрыта без отчёта», counted against the day — not a restart", () => {
    // The relay started at 07:00, the run at 06:50, its last turn at 07:55, no agent at 08:00.
    const at = Date.parse("2026-12-29T03:00:00.000Z");
    const t = task("DST-5", { status: "in_progress", updatedAt: new Date(at - 5 * MIN).toISOString() });
    const open = run({ role: "executor", taskId: t.id, agentId: "a-5", workspaceId: "w-5", startedAt: "2026-12-29T01:50:00.000Z", lastTurn: "completed", lastTurnAt: "2026-12-29T02:55:00.000Z", turns: 4 });
    const view = { ...t, threads: [thread("a-5", { workspaceId: "w-5", presetName: "Dev", attachedAt: open.startedAt, liveStatus: "closed" })] };
    const base = { now: at, tasks: [view], openRuns: [open], runsToday: [open], relayStartedAt: "2026-12-29T02:00:00.000Z" };
    const actions = decide(snap({ ...base, aliveAtRelayStart: new Set(["a-5"]) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "silent", detail: "сессия закрыта без отчёта" })]);
    expect(of(actions, "putResume").filter((a) => a.resume.reason === "restart")).toEqual([]);
    expect(text(actions).some((l) => l.includes("демон перезапущен"))).toBe(false);
    expect(of(actions, "comment").some((c) => c.body.includes("демон перезапущен"))).toBe(false);
    // The day's limit counts it: with two ordinary runs of the day, 3 of 3.
    const closed = of(actions, "closeRun")[0]!;
    const ended = { ...open, endedAt: base.relayStartedAt, outcome: closed.outcome, detail: closed.detail ?? null } as RelayRun;
    const earlier = [1, 2].map((n) => run({ role: "executor", taskId: t.id, startedAt: `2026-12-29T00:${n}0:00.000Z`, endedAt: `2026-12-29T00:${n}5:00.000Z`, outcome: "reported" }));
    const day = [...earlier, ended];
    expect(executorDayLimit(snap({ ...base, tasks: [{ ...view, status: "todo" }], openRuns: [], runsToday: day, taskRuns: history(...day) }), t.id)).toBe("запусков исполнителя сегодня 3 из 3");
    // The same run gone already on the first pass after the start: closed with the daemon.
    const killed = decide(snap({ ...base, aliveAtRelayStart: new Set() }));
    expect(of(killed, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, detail: DAEMON })]);
    // No first pass known (older snapshots): nothing is read as closed with the daemon.
    const unknown = decide(snap({ ...base, aliveAtRelayStart: null }));
    expect(of(unknown, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, detail: "сессия закрыта без отчёта" })]);
  });

  it("a reviewer alive on the first pass after the start and closed later: a failed check, not a restart", () => {
    const t = task("DST-71", { status: "in_review", updatedAt: iso(50 * MIN), comments: [comment({ kind: "system", authorName: "agent (x)", body: "Status changed to In Review by agent (x)", createdAt: iso(50 * MIN) })] });
    const open = run({ role: "reviewer", taskId: t.id, agentId: "rev-2", startedAt: iso(2 * MIN) });
    const actions = decide(snap({ tasks: [t], openRuns: [open], runsToday: [open], relayStartedAt: RESTART, aliveAtRelayStart: new Set(["rev-2"]) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "failed", detail: "сессия проверяющего закрыта без вердикта" })]);
    expect(text(actions).some((l) => l.includes("демон перезапущен"))).toBe(false);
  });

  it("an agent still listed after the start is not closed with the daemon", () => {
    const { t, open } = killedRun();
    const actions = decide(snap({ tasks: [t], openRuns: [open], live: live(agent("a-68", "running")), relayStartedAt: RESTART }));
    expect(of(actions, "closeRun")).toEqual([]);
  });

  it("the next pass: the queue carries it on as a continuation in the same workspace", () => {
    const { t, open } = killedRun();
    const closed = { ...open, endedAt: iso(60_000), outcome: "silent" as const, detail: DAEMON };
    const back = { ...t, status: "todo" as const };
    const resumeRow = { taskId: t.id, reason: "restart", workspaceId: "w-68", reportCommentId: null, note: null, createdAt: iso(60_000) };
    const actions = decide(snap({ tasks: [back], taskRuns: history(closed), runsToday: [closed], resumes: [resumeRow], relayStartedAt: RESTART }));
    expect(of(actions, "launchExecutor")).toEqual([expect.objectContaining({ taskId: t.id, reason: "resume", resume: expect.objectContaining({ reason: "restart", workspaceId: "w-68" }) })]);
  });
});

describe("relay: a run closed with the daemon is not counted against runsPerTaskPerDay (PLG-140)", () => {
  // FVP-14 on 29.12: two runs earlier today, the third closed with the daemon at 01:07.
  const day = (taskId: string, n: number, patch: Partial<RelayRun> = {}) =>
    run({ role: "executor", taskId, startedAt: iso((60 - n) * MIN), endedAt: iso((59 - n) * MIN), outcome: "reported", ...patch });

  it("two runs and one closed with the daemon: 2 of 3, the task is started again today; a third ordinary run fills the limit", () => {
    const t = task("DST-14", { status: "todo" });
    const runs = [day(t.id, 1), day(t.id, 2), day(t.id, 3, { outcome: "silent", detail: DAEMON })];
    const s = snap({ tasks: [t], runsToday: runs, taskRuns: history(...runs) });
    expect(s.chain.limits.runsPerTaskPerDay).toBe(3);
    expect(executorDayLimit(s, t.id)).toBeNull();
    expect(of(decide(s), "launchExecutor").map((a) => a.taskId)).toEqual([t.id]);
    const full = [...runs.slice(0, 2), day(t.id, 3, { outcome: "silent", detail: "сессия закрыта без отчёта" })];
    expect(executorDayLimit(snap({ tasks: [t], runsToday: full, taskRuns: history(...full) }), t.id)).toBe("запусков исполнителя сегодня 3 из 3");
  });

  it("a reviewer closed with the daemon: no failed check, the check runs again — neither «twice failed» nor the day's limit counts it", () => {
    const t = task("DST-70", { status: "in_review", updatedAt: iso(50 * MIN), comments: [comment({ kind: "system", authorName: "agent (x)", body: "Status changed to In Review by agent (x)", createdAt: iso(50 * MIN) })] });
    const open = run({ role: "reviewer", taskId: t.id, agentId: "rev-1", startedAt: iso(2 * MIN) });
    const actions = decide(snap({ tasks: [t], openRuns: [open], runsToday: [open], relayStartedAt: RESTART }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "failed", detail: DAEMON })]);
    expect(text(actions).some((l) => l.includes("проверка не удалась"))).toBe(false);
    expect(text(actions, "status").some((l) => l.startsWith("DST-70: демон перезапущен"))).toBe(true);
    // Three checks closed with the daemon today: the queue still starts the check.
    const killed = [1, 2, 3].map((n) => run({ role: "reviewer", taskId: t.id, startedAt: iso((40 - n) * MIN), endedAt: iso((39 - n) * MIN), outcome: "failed", detail: DAEMON }));
    const again = decide(snap({ tasks: [t], runsToday: killed, taskRuns: history(...killed) }));
    expect(of(again, "launchReviewer").map((a) => a.taskId)).toEqual([t.id]);
  });
});

// FVP-39 on 29.12, as the relay's store had it (UTC): the run 1a8480a2 started 17:54:18, the lead's
// --notify interrupted its turn at 17:54:57 (`canceled`, turns 1) and a new one began; the app stopped
// the daemon at 17:58:55 with that turn failing «Failed to spawn Claude Code process: Process launcher
// helper IPC disconnected unexpectedly» — the relay was down and never saw it. The daemon started again at
// 18:08:35; the pass at 18:08:44 closed the run «ход остановлен владельцем», and the task stood In
// Progress 15 hours: the PLG-110 rule leaves the owner's stop alone, the duty saw no line (PLG-246).
const SPAWN = "Failed to spawn Claude Code process: Process launcher helper IPC disconnected unexpectedly";
const FVP_AGENT = "dc4b3f10-2733-4967-b6c7-0084cc41bdb1";
function fvp39(runPatch: Partial<RelayRun> = {}) {
  const t = task("DST-39", {
    status: "in_progress",
    updatedAt: "2026-12-29T17:55:02.159Z",
    threads: [thread(FVP_AGENT, { liveStatus: "closed", workspaceId: "w-39", presetName: "Dev", attachedAt: "2026-12-29T17:54:19.934Z" })],
    comments: [
      comment({ kind: "system", authorName: "Tasks", body: "Status changed to In Progress · dispatched to Dev", createdAt: "2026-12-29T17:54:20.162Z" }),
      comment({ id: "c-lead", authorName: "agent (lead)", body: "Ведущий: `fv report` бери из ветки.", createdAt: "2026-12-29T17:54:57.941Z" }),
      comment({ id: "c-took", threadId: FVP_AGENT, body: "Принял: расшифровываю `fv report` из ветки.", createdAt: "2026-12-29T17:55:02.159Z" }),
    ],
  });
  const open = run({
    role: "executor",
    taskId: t.id,
    agentId: FVP_AGENT,
    workspaceId: "w-39",
    reason: "queue",
    startedAt: "2026-12-29T17:54:18.756Z",
    turns: 1,
    lastTurn: "canceled",
    lastTurnAt: "2026-12-29T17:54:57.946Z",
    ...runPatch,
  });
  return { t, open };
}
const FVP_START = "2026-12-29T18:08:36.000Z";
const FVP_PASS = Date.parse("2026-12-29T18:08:44.149Z");

describe("relay: FVP-39 — the turn after a --notify interrupt cut off by the daemon is no owner's stop (PLG-246)", () => {
  it("the last seen turn canceled, the agent gone on the first pass after the start: closed with the daemon, Todo as a continuation, the feed names the restart", () => {
    const { t, open } = fvp39();
    const actions = decide(snap({ now: FVP_PASS, tasks: [t], openRuns: [open], runsToday: [open], relayStartedAt: FVP_START }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "silent", detail: DAEMON })]);
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    expect(of(actions, "putResume").map((a) => a.resume)).toEqual([{ taskId: t.id, reason: "restart", workspaceId: "w-39", reportCommentId: "c-took", note: null }]);
    expect(text(actions, "status")).toContain(`DST-39: демон перезапущен в 18:08 — сессия исполнителя (агент ${FVP_AGENT}) закрыта вместе с ним. Возвращена в Todo продолжением; запуск не считается в дневной лимит задачи.`);
    expect(of(actions, "closeRun").some((c) => c.detail === "ход остановлен владельцем")).toBe(false);
  });

  it("the failure seen before the daemon stopped: the same — closed with the daemon, not a failed run with a retry", () => {
    const { t, open } = fvp39({ turns: 2, lastTurn: "failed", lastTurnAt: "2026-12-29T17:58:55.666Z", lastError: SPAWN });
    const actions = decide(snap({ now: FVP_PASS, tasks: [t], openRuns: [open], runsToday: [open], relayStartedAt: FVP_START }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "silent", detail: DAEMON })]);
    expect(of(actions, "putResume").map((a) => a.resume.reason)).toEqual(["restart"]);
  });

  it("still the owner's stop: the agent alive (idle) after a canceled turn, or closed while the relay ran", () => {
    const { t, open } = fvp39();
    const idle = decide(snap({ now: FVP_PASS, tasks: [t], openRuns: [open], live: live(agent(FVP_AGENT, "idle")), relayStartedAt: FVP_START }));
    expect(of(idle, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "canceled", detail: "ход остановлен владельцем" })]);
    const later = decide(snap({ now: FVP_PASS, tasks: [t], openRuns: [open], relayStartedAt: FVP_START, aliveAtRelayStart: new Set([FVP_AGENT]) }));
    expect(of(later, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "canceled", detail: "ход остановлен владельцем" })]);
  });
});

describe("relay: the executor's process did not start — no work of the task (PLG-246)", () => {
  // The relay ran through it (started long before, the agent alive on its first pass): only the launcher failed.
  const at = Date.parse("2026-12-29T18:00:00.000Z");
  const base = { now: at, relayStartedAt: "2026-12-29T10:00:00.000Z", aliveAtRelayStart: new Set([FVP_AGENT]) };
  const failed = (patch: Partial<RelayRun> = {}) => fvp39({ turns: 2, lastTurn: "failed", lastTurnAt: "2026-12-29T17:58:55.666Z", lastError: SPAWN, ...patch });

  it("the session in error: Todo as a continuation in its workspace on this pass, the session archived, the cause on the card and in the feed", () => {
    const { t, open } = failed();
    const actions = decide(snap({ ...base, tasks: [t], openRuns: [open], runsToday: [open], live: live(agent(FVP_AGENT, "error", { lastError: SPAWN })) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "silent", detail: `процесс агента не запустился: ${SPAWN}` })]);
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: t.id, status: "todo" })]);
    expect(of(actions, "putResume").map((a) => a.resume)).toEqual([{ taskId: t.id, reason: "spawn", workspaceId: "w-39", reportCommentId: "c-took", note: null }]);
    expect(of(actions, "archiveAgent")).toEqual([expect.objectContaining({ runId: open.id, agentId: FVP_AGENT, archiveOwnWorkspace: false })]);
    expect(text(actions, "status")).toEqual([`DST-39: процесс исполнителя (агент ${FVP_AGENT}) не запустился в 17:58 — «${SPAWN}», отчёта нет. Возвращена в Todo продолжением; запуск не считается в дневной лимит задачи.`]);
    expect(of(actions, "comment").map((c) => c.body)).toEqual([expect.stringContaining("Эстафета: в 17:58 процесс исполнителя не запустился")]);
    expect(text(actions).some((l) => l.includes("две попытки"))).toBe(false);
  });

  it("the session closed: the same, nothing to archive", () => {
    const { t, open } = failed();
    const actions = decide(snap({ ...base, tasks: [t], openRuns: [open], runsToday: [open] }));
    expect(of(actions, "putResume").map((a) => a.resume.reason)).toEqual(["spawn"]);
    expect(of(actions, "archiveAgent")).toEqual([]);
  });

  it("not counted: two reported runs and one whose process did not start leave the task a run today (runsPerTaskPerDay 3), and no «два запуска не удались»", () => {
    const t = task("DST-39", { status: "todo" });
    const day = (n: number, patch: Partial<RelayRun> = {}) => run({ role: "executor", taskId: t.id, startedAt: iso((60 - n) * MIN), endedAt: iso((59 - n) * MIN), outcome: "reported", ...patch });
    const spawned = { outcome: "silent" as const, detail: `процесс агента не запустился: ${SPAWN}` };
    const runs = [day(1), day(2), day(3, spawned)];
    const s = snap({ tasks: [t], runsToday: runs, taskRuns: history(...runs) });
    expect(executorDayLimit(s, t.id)).toBeNull();
    const two = [day(1, spawned), day(2, spawned)];
    expect(executorDayLimit(snap({ tasks: [t], runsToday: two, taskRuns: history(...two) }), t.id)).toBeNull();
  });

  it("past two such runs a day the failure is as any other: a retry, then two failures — no endless relaunch", () => {
    const { t, open } = failed();
    const spawned = [1, 2].map((n) => run({ role: "executor", taskId: t.id, startedAt: `2026-12-29T1${n}:00:00.000Z`, endedAt: `2026-12-29T1${n}:01:00.000Z`, outcome: "silent", detail: `процесс агента не запустился: ${SPAWN}` }));
    const actions = decide(snap({ ...base, tasks: [t], openRuns: [open], runsToday: [...spawned, open], taskRuns: history(...spawned) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "failed", detail: SPAWN })]);
    expect(of(actions, "putResume").map((a) => a.resume.reason)).toEqual(["retry"]);
  });

  it("another error stays a failure: a retry, counted", () => {
    const { t, open } = failed({ lastError: "process exited with code 1" });
    const actions = decide(snap({ ...base, tasks: [t], openRuns: [open], runsToday: [open] }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "failed", detail: "process exited with code 1" })]);
    expect(of(actions, "putResume").map((a) => a.resume.reason)).toEqual(["retry"]);
  });
});

describe("relay: a task kept by the owner's stop with nobody alive is said in the feed for the duty (PLG-246)", () => {
  // The run closed «ход остановлен владельцем» at 18:08:44, its session gone; the duty's step 3 looks for such tasks.
  const stopped = () => {
    const { t, open } = fvp39();
    const ended = { ...open, endedAt: "2026-12-29T18:08:44.149Z", outcome: "canceled" as const, detail: "ход остановлен владельцем" };
    const card = { ...t, comments: [...t.comments, comment({ kind: "system", authorName: "Tasks", body: "No activity for 10 minutes, and no agent could be nudged.", createdAt: "2026-12-29T18:19:38.127Z" })] };
    return { card, ended };
  };

  it("longer than 30 minutes: one error line naming the task, the gone session and what to do — the task itself is not moved", () => {
    const { card, ended } = stopped();
    const s = snap({ now: Date.parse("2026-12-29T18:50:00.000Z"), tasks: [card], taskRuns: history(ended), runsToday: [ended] });
    const actions = decide(s);
    expect(text(actions, "error")).toEqual([
      `DST-39: в In Progress без живого исполнителя с 18:19 — агент ${FVP_AGENT} (claude) закрыт. Последний ход записан как остановленный владельцем, поэтому эстафета её сама не возвращает. Вернуть в очередь — \`paseo-tasks update DST-39 --status todo\`; владелец не останавливал — баг в PLG.`,
    ]);
    expect(of(actions, "journal").find((j) => j.event === "error")?.onceKey).toBe(`owner-stop-stale:${card.id}:2026-12-29T18:19:38.127Z`);
    expect(of(actions, "setStatus")).toEqual([]);
    expect(of(actions, "putResume")).toEqual([]);
  });

  it("quiet: under 30 minutes, or a session still alive (idle — the owner's to carry on)", () => {
    const { card, ended } = stopped();
    const early = decide(snap({ now: Date.parse("2026-12-29T18:40:00.000Z"), tasks: [card], taskRuns: history(ended), runsToday: [ended] }));
    expect(text(early, "error")).toEqual([]);
    const idle = decide(snap({ now: Date.parse("2026-12-29T20:00:00.000Z"), tasks: [card], taskRuns: history(ended), runsToday: [ended], live: live(agent(FVP_AGENT, "idle")) }));
    expect(text(idle, "error")).toEqual([]);
  });
});
