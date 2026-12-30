// Fork tests (FORK.md): a ZeroSub continuation of the product, the lead of an epic, the director and
// the handoff (PLG-136). Before, the relay saw only the failed turn of these roles: it closed the run
// «не справился», and the continuation worked on outside the count — no place on the board, and a
// retry of the handoff or the lead beside it (two agents on one turn). The executor's and the
// reviewer's continuations are in test/relay-continuation.test.ts (PLG-94, PLG-95); the actions
// carried out are in test/relay-flow.test.ts, scenarios «PLG-136».
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import { leadRunReason, productRunReason, urgentRunReason } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { HANDOFF_PLAN_REASON } from "../server/relay/prompts";
import type { RelayRun } from "../server/relay/state";
import { FAILED_TURN_SETTLE_MS } from "../server/relay/continuation";

const NOW = Date.parse("2026-12-29T10:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const CREDIT = "Credit balance is too low · Add funds: clau.de/add-funds";
const CRASH = "process exited with code 1";

function config(chainPatch: Record<string, unknown> = {}): RelayConfig {
  const parsed = parseRelayConfig(
    JSON.stringify({
      version: 1,
      notifyCommand: ["notify", "{taskKey}", "{message}"],
      maxAgents: 3,
      urgentExtra: 1,
      chains: [
        {
          id: "factory",
          mode: "live",
          projects: ["PLG"],
          homeTask: "PLG-1",
          handoff: { preset: "Handoff", fallbackPreset: "Handoff B" },
          executors: { PLG: { preset: "Dev", fallbackPreset: "Dev B", reviewPresets: ["Review Codex", "Review Claude"] } },
          product: { preset: "Product", fallbackPreset: "Product B" },
          director: { preset: "Director", fallbackPreset: "Director B", directory: "/hq" },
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
    presetName: "Dev",
    provider: "claude",
    attempt: 1,
    reason: null,
    startedAt: iso(10 * MIN),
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
  const cfg = patch.cfg ?? config();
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
      { id: "p-rc", name: "Review Codex", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-rl", name: "Review Claude", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-h", name: "Handoff", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-hb", name: "Handoff B", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-pr", name: "Product", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-pr-b", name: "Product B", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-dir", name: "Director", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-dir-b", name: "Director B", providerId: "codex", fallbackPresetIds: [] },
    ],
    reviewHeads: new Map(),
    dryRun: false,
    ...patch,
    tasks: all,
  } as ChainSnapshot;
}

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const summaryOf = (actions: Action[]) => of(actions, "summary")[0]!;
const launches = (actions: Action[]) => actions.filter((a) => a.kind.startsWith("launch"));
const agentLabel = (b: LiveAgent) => `агент ${b.id} (${b.provider!.split("/")[0]})`;

// A run of the role whose turn failed on the account's credit twenty seconds ago (past FAILED_TURN_SETTLE_MS: no new turn in the same agent), and its agent in error.
const failedTurn = (patch: Partial<RelayRun> & Pick<RelayRun, "role" | "taskId">) =>
  run({ workspaceId: "w-src", lastTurn: "failed", lastTurnAt: iso(20_000), lastError: CREDIT, ...patch });
const inError = (r: RelayRun) => agent(r.agentId!, "error", { workspaceId: "w-src", lastError: r.lastError, updatedAt: iso(3000) });
// ZeroSub's continuation of `from`: a Codex agent in the same workspace, the label its only link.
const carried = (from: string | null | undefined, patch: Partial<LiveAgent> = {}) =>
  agent(`c-${(seq += 1)}`, "running", { provider: "codex", continuedFrom: from, createdAt: iso(2000), workspaceId: "w-src", updatedAt: iso(1000), ...patch });
// The continuation's own run, as act writes it: the role and the reason of the failed run.
const ownRun = (r: RelayRun, b: LiveAgent, patch: Partial<RelayRun> = {}): RelayRun =>
  ({ ...r, id: `r-of-${r.id}`, agentId: b.id, provider: "codex", startedAt: b.createdAt!, lastTurn: null, lastTurnAt: null, lastError: null, ...patch });
const closedFailed = (r: RelayRun, msAgo: number): RelayRun => ({ ...r, endedAt: iso(msAgo), outcome: "failed", detail: r.lastError });
const attached = (b: LiveAgent) => ({ threadId: b.id, liveStatus: "working", workspaceId: b.workspaceId, presetName: null, attachedAt: iso(2000) });
const history = (...runs: RelayRun[]) => {
  const map = new Map<string, RelayRun[]>();
  for (const r of runs) map.set(r.taskId, [...(map.get(r.taskId) ?? []), r]);
  return map;
};

// ── The product on questions from below ──────────────────────────────
describe("relay: the product's session ZeroSub carried on (PLG-136)", () => {
  const sys = (body: string, createdAt: string) => comment({ kind: "system", authorName: "Tasks", body, createdAt });
  const question = (comments: CommentView[] = []) =>
    task("PLG-5", {
      status: "on_hold",
      labels: ["question"],
      comments: [comment({ body: "Вопрос: продакту — вариант A или Б?", createdAt: iso(50 * MIN) }), sys("Labels changed to question by agent (x)", iso(49 * MIN)), ...comments],
    });
  const productTurn = (patch: Partial<RelayRun> = {}) =>
    failedTurn({ role: "product", taskId: "t-PLG-5", reason: productRunReason("PLG", ["t-PLG-5"]), presetName: "Product", ...patch });

  it("the turn stopped on the account's limit and ZeroSub carried it on: the run closes failed, the continuation gets a product run with the same reason — no retry, no archive", () => {
    const r = productTurn();
    const b = carried(r.agentId);
    const actions = decide(snap({ tasks: [question()], openRuns: [r], live: live(inError(r), b) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed", detail: CREDIT })]);
    expect(of(actions, "adoptContinuation")).toEqual([
      expect.objectContaining({ role: "product", reason: r.reason, taskId: "t-PLG-5", agentId: b.id, ofRunId: r.id, attempt: 1, presetName: "Product", workspaceId: "w-src", turn: null }),
    ]);
    expect(launches(actions)).toEqual([]);
    expect(of(actions, "archiveAgent")).toEqual([]);
    // No «не справился»: the product's turn goes on.
    expect(of(actions, "journal").filter((j) => j.text.includes("не справился"))).toEqual([]);
  });

  it("while it works: its run is the product's, no second product; its «Продакт: …» is the product's answer and its end closes the turn", () => {
    const r = productTurn();
    const b = carried(r.agentId);
    const run2 = ownRun(r, b);
    const t = question();
    const during = decide(snap({ tasks: [{ ...t, threads: [attached(b)] }], openRuns: [run2], taskRuns: history(closedFailed(r, 2000)), live: live(b) }));
    expect(of(during, "closeRun")).toEqual([]);
    expect(launches(during)).toEqual([]);
    expect(of(during, "notify")).toEqual([]);

    const answer = comment({ kind: "agent", threadId: b.id, createdAt: iso(1000), body: "Продакт: вариант A." });
    const done = decide(snap({ tasks: [{ ...t, comments: [...t.comments, answer], threads: [attached(b)] }], openRuns: [{ ...run2, lastTurn: "completed", lastTurnAt: iso(500) }], taskRuns: history(closedFailed(r, 2000)), live: live({ ...b, status: "idle" }) }));
    expect(of(done, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "reported" })]);
    expect(of(done, "archiveAgent")).toEqual([expect.objectContaining({ runId: run2.id, agentId: b.id })]);
    expect(launches(done)).toEqual([]);
  });

  it("the pass came before the continuation: the failed turn is closed — the continuation gets the run, no retry, no «дважды не справился»", () => {
    const first = closedFailed(productTurn({ startedAt: iso(30 * MIN) }), 20 * MIN);
    const second = closedFailed(productTurn({ attempt: 2, presetName: "Product B" }), 4000);
    const b = carried(second.agentId, { createdAt: iso(3000) });
    const actions = decide(snap({ tasks: [question()], taskRuns: history(first, second), runsToday: [first, second], live: live(inError(second), b) }));
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "product", reason: second.reason, agentId: b.id, ofRunId: second.id, attempt: 2 })]);
    expect(launches(actions)).toEqual([]);
    expect(of(actions, "notify")).toEqual([]);
  });

  it("without a continuation it is as before: «не справился», a retry on the next pass; on a limit the agent waits a while for ZeroSub, then goes", () => {
    const r = productTurn();
    const now = decide(snap({ tasks: [question()], openRuns: [r], live: live(inError(r)) }));
    expect(of(now, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed" })]);
    expect(of(now, "journal").some((j) => j.text === `Продакт PLG не справился: ${CREDIT}.`)).toBe(true);
    expect(of(now, "archiveAgent")).toEqual([]);
    const closed = closedFailed(r, MIN);
    const next = decide(snap({ tasks: [question()], taskRuns: history(closed), runsToday: [closed], live: live(inError(r)) }));
    expect(of(next, "launchProduct")).toEqual([expect.objectContaining({ prefix: "PLG", attempt: 2 })]);
    expect(of(next, "archiveAgent")).toEqual([]);
    const late = { ...closed, endedAt: iso(3 * MIN) };
    const after = decide(snap({ tasks: [question()], taskRuns: history(late), runsToday: [late], live: live(inError(r)) }));
    expect(of(after, "archiveAgent")).toEqual([expect.objectContaining({ runId: r.id, agentId: r.agentId, archiveOwnWorkspace: false })]);
    // A crash, not a limit: archived at once, as before.
    const crash = productTurn({ lastError: CRASH });
    expect(of(decide(snap({ tasks: [question()], openRuns: [crash], live: live(inError(crash)) })), "archiveAgent")).toEqual([expect.objectContaining({ runId: crash.id })]);
  });

  it("a continuation beside the retry the relay already started is two agents on one turn: counted on the board, said once, nothing new starts", () => {
    const r = closedFailed(productTurn({ startedAt: iso(30 * MIN) }), 20 * MIN);
    const retry = run({ role: "product", taskId: "t-PLG-5", reason: r.reason, attempt: 2, presetName: "Product B", provider: "codex", startedAt: iso(15 * MIN) });
    const b = carried(r.agentId, { createdAt: iso(10 * MIN) });
    const work = [task("PLG-6"), task("PLG-7")];
    const actions = decide(snap({ tasks: [question(), ...work], openRuns: [retry], taskRuns: history(r), live: live(agent(retry.agentId!), b) }));
    expect(of(actions, "adoptContinuation")).toEqual([]);
    expect(of(actions, "launchProduct")).toEqual([]);
    expect(of(actions, "journal").filter((j) => j.onceKey === `stray:${b.id}`)).toEqual([
      expect.objectContaining({ event: "error", taskId: "t-PLG-5", text: `PLG-5: продолжение сбойной сессии (${agentLabel(b)}) работает вместе с продактом PLG эстафеты — два агента на одном ходе; нового запуска нет.` }),
    ]);
    // maxAgents 3: the product, its stray continuation — one executor, not two.
    expect(of(actions, "launchExecutor")).toHaveLength(1);
  });
});

// ── Review round 1 (PLG-136): several questions, and a continuation attached in advance ──
describe("relay: the product's continuation on several questions and attached to the card (PLG-136 check)", () => {
  const sys = (body: string, createdAt: string) => comment({ kind: "system", authorName: "Tasks", body, createdAt });
  const question = (key: string, patch: Partial<TaskView> = {}) =>
    task(key, {
      status: "on_hold",
      labels: ["question"],
      comments: [comment({ body: `Вопрос: продакту — ${key}: вариант A или Б?`, createdAt: iso(50 * MIN) }), sys("Labels changed to question by agent (x)", iso(49 * MIN))],
      ...patch,
    });
  // The turn on two questions, the first (where the run is kept) PLG-5; it closed failed 4 s ago.
  const twoQuestions = () =>
    closedFailed(failedTurn({ role: "product", taskId: "t-PLG-5", reason: productRunReason("PLG", ["t-PLG-5", "t-PLG-6"]), presetName: "Product" }), 4000);

  for (const first of ["todo", "done", "canceled"] as const) {
    it(`the first question is ${first} and the second still waits: the continuation gets the product's run, no second product`, () => {
      const r = twoQuestions();
      const b = carried(r.agentId);
      const tasks = [question("PLG-5", first === "todo" ? {} : { status: first, labels: [] }), question("PLG-6")];
      const actions = decide(snap({ tasks, taskRuns: history(r), runsToday: [r], live: live(inError(r), b) }));
      expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "product", reason: r.reason, taskId: "t-PLG-5", agentId: b.id, ofRunId: r.id })]);
      expect(launches(actions)).toEqual([]);
      expect(of(actions, "journal").filter((j) => j.onceKey === `stray:${b.id}`)).toEqual([]);
    });
  }

  it("every question of the turn is closed: the continuation is not adopted, yet while it works no second product starts for a new question", () => {
    const r = twoQuestions();
    const b = carried(r.agentId);
    const tasks = [task("PLG-5", { status: "done" }), task("PLG-6", { status: "canceled" }), question("PLG-7")];
    const actions = decide(snap({ tasks, taskRuns: history(r), runsToday: [r], live: live(inError(r), b) }));
    expect(of(actions, "adoptContinuation")).toEqual([]);
    expect(of(actions, "journal").filter((j) => j.onceKey === `stray:${b.id}`)).toEqual([
      expect.objectContaining({ event: "note", text: `PLG-5: продолжение сбойной сессии (${agentLabel(b)}) работает, а ход продакта PLG закрыт — считаю работой на доске, ничего не запускаю.` }),
    ]);
    expect(launches(actions)).toEqual([]);
    // It is gone: the new question gets its product.
    const after = decide(snap({ tasks, taskRuns: history(r), runsToday: [r], live: live(inError(r), { ...b, status: "closed" }) }));
    expect(of(after, "launchProduct")).toEqual([expect.objectContaining({ prefix: "PLG", taskIds: ["t-PLG-7"] })]);
  });

  it("a continuation attached to the card before the pass takes one place of its role, not an executor's too", () => {
    const cfg = config({ concurrency: 1 });
    const max2 = { ...cfg, maxAgents: 2 };
    const r = failedTurn({ role: "product", taskId: "t-PLG-5", reason: productRunReason("PLG", ["t-PLG-5"]), presetName: "Product" });
    const b = carried(r.agentId);
    const ready = task("PLG-8");
    const pass = (threads: ReturnType<typeof attached>[]) =>
      decide(snap({ cfg: max2, tasks: [question("PLG-5", { threads }), ready], openRuns: [r], live: live(inError(r), b) }));
    for (const actions of [pass([]), pass([attached(b)])]) {
      expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "product", agentId: b.id })]);
      expect(of(actions, "launchExecutor")).toEqual([expect.objectContaining({ taskId: ready.id })]);
    }
  });
});

// ── Urgent: the product, then the director ───────────────────────────
describe("relay: the urgent product's and the director's sessions ZeroSub carried on (PLG-136)", () => {
  const raised = comment({ body: "Срочно: сайт отдаёт 502 с 09:50", createdAt: iso(10 * MIN), threadId: "exec", authorName: "agent (exec)" });
  const passUp = comment({ body: "К директору: срочно — нужен откат DNS", createdAt: iso(8 * MIN), threadId: "prod", authorName: "agent (prod)" });
  const urgentTask = (comments: CommentView[] = [raised]) => task("PLG-5", { status: "in_progress", labels: ["urgent"], comments });
  const urgentTurn = (stage: "product" | "director", patch: Partial<RelayRun> = {}) =>
    failedTurn({ role: stage, taskId: "t-PLG-5", reason: urgentRunReason(stage, "PLG", "t-PLG-5"), presetName: stage === "director" ? "Director" : "Product", startedAt: iso(5 * MIN), ...patch });

  it("the urgent product stopped on its limit and ZeroSub carried it on: the continuation gets the urgent run — no second product, not the director", () => {
    const r = urgentTurn("product");
    const b = carried(r.agentId);
    const actions = decide(snap({ tasks: [urgentTask()], openRuns: [r], live: live(inError(r), b) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed", detail: CREDIT })]);
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "product", reason: r.reason, agentId: b.id, ofRunId: r.id })]);
    expect(of(actions, "launchUrgent")).toEqual([]);
    expect(of(actions, "archiveAgent")).toEqual([]);
    // The next pass: its run is open — still nobody new; the board counts it.
    const run2 = ownRun(r, b);
    const next = decide(snap({ tasks: [urgentTask()], openRuns: [run2], taskRuns: history(closedFailed(r, 2000)), live: live(b) }));
    expect(of(next, "launchUrgent")).toEqual([]);
    expect(of(next, "closeRun")).toEqual([]);
  });

  it("the director's session carried on: the continuation is the director on the urgent task — no second director, not archived when its turn ends", () => {
    const r = urgentTurn("director");
    const t = urgentTask([raised, passUp]);
    const b = carried(r.agentId);
    const actions = decide(snap({ tasks: [t], openRuns: [r], live: live(inError(r), b) }));
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "director", reason: r.reason, agentId: b.id })]);
    expect(of(actions, "launchUrgent")).toEqual([]);
    expect(of(actions, "journal").filter((j) => j.text.includes("не справился"))).toEqual([]);
    // Its turn ends: closed, and the director stays (the owner's answer comes back to it).
    const run2 = { ...ownRun(r, b), lastTurn: "completed" as const, lastTurnAt: iso(500) };
    const done = decide(snap({ tasks: [t], openRuns: [run2], taskRuns: history(closedFailed(r, 2000)), live: live({ ...b, status: "idle" }) }));
    expect(of(done, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "reported" })]);
    expect(of(done, "archiveAgent")).toEqual([]);
  });

  it("the pass came before the continuation: the product's or the director's failed turn is closed — the continuation gets the run, no retry", () => {
    for (const stage of ["product", "director"] as const) {
      const r = closedFailed(urgentTurn(stage), 4000);
      const b = carried(r.agentId, { createdAt: iso(3000) });
      const t = urgentTask(stage === "director" ? [raised, passUp] : [raised]);
      const actions = decide(snap({ tasks: [t], taskRuns: history(r), runsToday: [r], live: live(inError(r), b) }));
      expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: stage, reason: r.reason, agentId: b.id, ofRunId: r.id })]);
      expect(of(actions, "launchUrgent")).toEqual([]);
      // Without the continuation: the retry, as before.
      expect(of(decide(snap({ tasks: [t], taskRuns: history(r), runsToday: [r], live: live(inError(r)) })), "launchUrgent")).toEqual([expect.objectContaining({ stage, attempt: 2 })]);
    }
  });
});

// ── The lead of an epic ──────────────────────────────────────────────
describe("relay: the lead's session ZeroSub carried on (PLG-136)", () => {
  const epic = (patch: Partial<TaskView> = {}) => task("PLG-51", { labels: ["epic"], status: "in_progress", title: "Stats dashboard", ...patch });
  const leadTurn = (patch: Partial<RelayRun> = {}) =>
    failedTurn({ role: "product", taskId: "t-PLG-51", reason: leadRunReason("PLG", "t-PLG-51", "plan"), presetName: "Product", ...patch });

  it("the plan step stopped on the limit and ZeroSub carried it on: the continuation gets the lead's run — no second lead", () => {
    const r = leadTurn();
    const b = carried(r.agentId);
    const actions = decide(snap({ tasks: [epic()], openRuns: [r], live: live(inError(r), b) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed", detail: CREDIT })]);
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "product", reason: r.reason, taskId: "t-PLG-51", agentId: b.id, ofRunId: r.id })]);
    expect(of(actions, "launchLead")).toEqual([]);
    expect(of(actions, "archiveAgent")).toEqual([]);
    expect(of(actions, "journal").filter((j) => j.text.includes("не справился"))).toEqual([]);
  });

  it("its turn is the lead's step: the epic In Review with its plan closes it as the lead's, no new lead", () => {
    const r = leadTurn();
    const b = carried(r.agentId);
    const run2 = { ...ownRun(r, b), lastTurn: "completed" as const, lastTurnAt: iso(500) };
    const actions = decide(snap({ tasks: [epic({ status: "in_review", threads: [attached(b)] })], openRuns: [run2], taskRuns: history(closedFailed(r, 2000)), live: live({ ...b, status: "idle" }) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "reported" })]);
    expect(of(actions, "journal").find((j) => j.event === "run")?.text).toBe("Ведущий эпика PLG-51 закончил ход (план): эпик In Review.");
    expect(of(actions, "launchLead")).toEqual([]);
  });

  it("the pass came before the continuation: the failed step is closed — the continuation gets the run, no retry beside it", () => {
    const r = closedFailed(leadTurn(), 4000);
    const b = carried(r.agentId, { createdAt: iso(3000) });
    const actions = decide(snap({ tasks: [epic()], taskRuns: history(r), runsToday: [r], live: live(inError(r), b) }));
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "product", reason: r.reason, agentId: b.id, ofRunId: r.id })]);
    expect(of(actions, "launchLead")).toEqual([]);
    // Without it: the retry on the fallback preset, as before.
    expect(of(decide(snap({ tasks: [epic()], taskRuns: history(r), runsToday: [r], live: live(inError(r)) })), "launchLead")).toEqual([expect.objectContaining({ attempt: 2, presetName: "Product B" })]);
  });
});

// ── The handoff ──────────────────────────────────────────────────────
describe("relay: the handoff's session ZeroSub carried on (PLG-136)", () => {
  const handoffTurn = (patch: Partial<RelayRun> = {}) =>
    failedTurn({ role: "handoff", taskId: "t-PLG-1", presetName: "Handoff", reason: HANDOFF_PLAN_REASON, ...patch });

  it("the handoff stopped on the limit and ZeroSub carried it on: the continuation gets the handoff's run — no retry beside it", () => {
    const r = handoffTurn();
    const b = carried(r.agentId);
    const actions = decide(snap({ openRuns: [r], live: live(inError(r), b) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed", detail: CREDIT })]);
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "handoff", reason: HANDOFF_PLAN_REASON, taskId: "t-PLG-1", agentId: b.id, ofRunId: r.id, attempt: 1 })]);
    expect(of(actions, "launchHandoff")).toEqual([]);
    expect(of(actions, "archiveAgent")).toEqual([]);
    expect(of(actions, "journal").filter((j) => j.text.includes("не справился"))).toEqual([]);
    // The handoff is at work: no executor runs past it, as with any handoff open.
    expect(summaryOf(actions).working).toBe(1);
  });

  it("the continuation's «Первой:» is the handoff's choice", () => {
    const r = handoffTurn();
    const b = carried(r.agentId);
    const work = task("PLG-7");
    const run2 = { ...ownRun(r, b), lastTurn: "completed" as const, lastTurnAt: iso(500), lastMessage: "Посмотрел доску.\nПервой: PLG-7 — самая срочная" };
    const actions = decide(snap({ tasks: [work], openRuns: [run2], taskRuns: history(closedFailed(r, 2000)), live: live({ ...b, status: "idle" }) }));
    expect(of(actions, "closeRun")).toEqual([expect.objectContaining({ runId: run2.id, outcome: "choice", suggestion: "PLG-7" })]);
    expect(of(actions, "chainState")).toContainEqual(expect.objectContaining({ patch: { firstTaskId: work.id } }));
    expect(of(actions, "launchHandoff")).toEqual([]);
  });

  it("without a continuation on a limit: the retry waits for the next pass (ZeroSub's moment) and the agent a while; a crash is retried at once, as before", () => {
    const r = handoffTurn();
    const now = decide(snap({ openRuns: [r], live: live(inError(r)) }));
    expect(of(now, "closeRun")).toEqual([expect.objectContaining({ runId: r.id, outcome: "failed" })]);
    expect(of(now, "launchHandoff")).toEqual([]);
    expect(of(now, "archiveAgent")).toEqual([]);
    const closed = closedFailed(r, 5000);
    const next = decide(snap({ taskRuns: history(closed), runsToday: [closed], live: live(inError(r)) }));
    expect(of(next, "launchHandoff")).toEqual([expect.objectContaining({ attempt: 2, retryOfRunId: r.id })]);
    const late = { ...closed, endedAt: iso(3 * MIN) };
    const after = decide(snap({ taskRuns: history(late), runsToday: [late], live: live(inError(r)) }));
    expect(of(after, "archiveAgent")).toEqual([expect.objectContaining({ runId: r.id, archiveOwnWorkspace: true })]);
    const crash = handoffTurn({ lastError: CRASH });
    const crashed = decide(snap({ openRuns: [crash], live: live(inError(crash)) }));
    expect(of(crashed, "launchHandoff")).toEqual([expect.objectContaining({ attempt: 2, retryOfRunId: crash.id })]);
    expect(of(crashed, "archiveAgent")).toEqual([expect.objectContaining({ runId: crash.id, archiveOwnWorkspace: true })]);
  });

  it("the pass came before the continuation: the failed handoff is closed — the continuation gets the run, the retry does not start", () => {
    const r = closedFailed(handoffTurn(), 4000);
    const b = carried(r.agentId, { createdAt: iso(3000) });
    const actions = decide(snap({ taskRuns: history(r), runsToday: [r], live: live(inError(r), b) }));
    expect(of(actions, "adoptContinuation")).toEqual([expect.objectContaining({ role: "handoff", reason: HANDOFF_PLAN_REASON, agentId: b.id, ofRunId: r.id })]);
    expect(of(actions, "launchHandoff")).toEqual([]);
    expect(of(actions, "archiveAgent")).toEqual([]);
    // A continuation that failed before it was seen is no turn: the retry goes as before.
    const dead = carried(r.agentId, { status: "error", lastError: CRASH });
    expect(of(decide(snap({ taskRuns: history(r), runsToday: [r], live: live(inError(r), dead) })), "launchHandoff")).toEqual([expect.objectContaining({ retryOfRunId: r.id })]);
  });

  it("a continuation beside the handoff's retry is two handoffs: said once, counted, nothing new starts", () => {
    const r = closedFailed(handoffTurn({ startedAt: iso(30 * MIN) }), 20 * MIN);
    const retry = run({ role: "handoff", taskId: "t-PLG-1", attempt: 2, presetName: "Handoff B", provider: "codex", startedAt: iso(15 * MIN) });
    const b = carried(r.agentId, { createdAt: iso(10 * MIN) });
    const actions = decide(snap({ openRuns: [retry], taskRuns: history(r), live: live(agent(retry.agentId!), b) }));
    expect(of(actions, "adoptContinuation")).toEqual([]);
    expect(of(actions, "launchHandoff")).toEqual([]);
    expect(of(actions, "journal").filter((j) => j.onceKey === `stray:${b.id}`)).toEqual([
      expect.objectContaining({ event: "error", text: `PLG-1: продолжение сбойной сессии (${agentLabel(b)}) работает вместе с передающим эстафеты — два агента на одном ходе; нового запуска нет.` }),
    ]);
  });
});

// ── The same agent carries the turn on (PLG-234) ─────────────────────
// ZeroSub carries a session stopped on its account's limit on in the same agent too: a new turn on another
// account 1–3 s after the failure, no new agent, no label (PLG-212 fixed it for the executor). The product,
// the urgent product, the director, the lead and the handoff closed «failed» while their agent worked again,
// and a retry started beside it — two agents on one turn. The reviewer's case is in relay-continuation.test.ts.
describe("relay: a failed turn of the product, the lead, the director or the handoff carried on in the same agent (PLG-234)", () => {
  const FIVE_HOUR = "You've hit your 5-hour limit · resets 7pm (Asia/Almaty)";
  const question = () =>
    task("PLG-5", { status: "on_hold", labels: ["question"], comments: [comment({ body: "Вопрос: продакту — вариант A или Б?", createdAt: iso(50 * MIN) })] });
  const raised = comment({ body: "Срочно: сайт отдаёт 502 с 09:50", createdAt: iso(10 * MIN), threadId: "exec", authorName: "agent (exec)" });
  const passUp = comment({ body: "К директору: срочно — нужен откат DNS", createdAt: iso(8 * MIN), threadId: "prod", authorName: "agent (prod)" });
  const roles: { name: string; tasks: () => TaskView[]; turn: Partial<RelayRun> & Pick<RelayRun, "role" | "taskId">; failedLine: RegExp | null }[] = [
    { name: "the product", tasks: () => [question()], turn: { role: "product", taskId: "t-PLG-5", reason: productRunReason("PLG", ["t-PLG-5"]), presetName: "Product" }, failedLine: /^Продакт PLG не справился: / },
    {
      name: "the urgent product",
      tasks: () => [task("PLG-5", { status: "in_progress", labels: ["urgent"], comments: [raised] })],
      turn: { role: "product", taskId: "t-PLG-5", reason: urgentRunReason("product", "PLG", "t-PLG-5"), presetName: "Product" },
      failedLine: /^Продакт PLG не справился со срочным PLG-5: /,
    },
    {
      name: "the director",
      tasks: () => [task("PLG-5", { status: "in_progress", labels: ["urgent"], comments: [raised, passUp] })],
      turn: { role: "director", taskId: "t-PLG-5", reason: urgentRunReason("director", "PLG", "t-PLG-5"), presetName: "Director" },
      failedLine: /^Директор не справился со срочным PLG-5: /,
    },
    {
      name: "the lead of an epic",
      tasks: () => [task("PLG-51", { labels: ["epic"], status: "in_progress", title: "Stats dashboard" })],
      turn: { role: "product", taskId: "t-PLG-51", reason: leadRunReason("PLG", "t-PLG-51", "plan"), presetName: "Product" },
      failedLine: /^Ведущий эпика PLG-51 не справился \(/,
    },
    // The handoff's first failure writes no line of its own (its retry follows); the closed run is the sign.
    { name: "the handoff", tasks: () => [], turn: { role: "handoff", taskId: "t-PLG-1", reason: HANDOFF_PLAN_REASON, presetName: "Handoff" }, failedLine: null },
  ];
  const failedAgo = (r: (typeof roles)[number], msAgo: number) => run({ workspaceId: "w-src", startedAt: iso(5 * MIN + 30_000), lastTurn: "failed", lastTurnAt: iso(msAgo), lastError: FIVE_HOUR, turns: 2, ...r.turn });
  const failures = (actions: Action[]) => of(actions, "journal").filter((j) => j.text.includes("не справился"));

  for (const role of roles) {
    it(`${role.name}: the turn failed on the limit and the same agent began a new turn → the run stays open, no retry, no «не справился»`, () => {
      // A second after the failure and minutes into the new turn; the new turn waiting for a permission too.
      for (const [msAgo, status, pending] of [[2_000, "running", []], [5 * MIN, "running", []], [2_000, "idle", ["p-1"]]] as const) {
        const r = failedAgo(role, msAgo);
        const actions = decide(snap({ tasks: role.tasks(), openRuns: [r], live: live(agent(r.agentId!, status, { workspaceId: "w-src", pendingPermissionIds: [...pending] })) }));
        expect(of(actions, "closeRun")).toEqual([]);
        expect(launches(actions)).toEqual([]);
        expect(of(actions, "archiveAgent")).toEqual([]);
        expect(failures(actions)).toEqual([]);
      }
      // Its new turn ends as any turn of the role: closed as done, not failed.
      const r = { ...failedAgo(role, 5 * MIN), lastTurn: "completed" as const, lastTurnAt: iso(1000), lastMessage: "Разобрал.\nПервой: нет" };
      const done = decide(snap({ tasks: role.tasks(), openRuns: [r], live: live(agent(r.agentId!, "idle", { workspaceId: "w-src" })) }));
      expect(of(done, "closeRun").map((c) => c.outcome)).not.toContain("failed");
    });

    it(`${role.name}: a pass between the failure and the new turn waits FAILED_TURN_SETTLE_MS; no new turn by then → failed, as before`, () => {
      const r = failedAgo(role, 2_000);
      // The agent idle, in error, or gone from the live list for a moment (reopened on another account).
      for (const agents of [[agent(r.agentId!, "idle")], [agent(r.agentId!, "error", { lastError: FIVE_HOUR })], []]) {
        const between = decide(snap({ tasks: role.tasks(), openRuns: [r], live: live(...agents) }));
        expect(of(between, "closeRun")).toEqual([]);
        expect(launches(between)).toEqual([]);
        expect(failures(between)).toEqual([]);
      }
      // The session really stopped: no new turn within the wait.
      const late = failedAgo(role, FAILED_TURN_SETTLE_MS + 1_000);
      const dead = decide(snap({ tasks: role.tasks(), openRuns: [late], live: live(agent(late.agentId!, "error", { lastError: FIVE_HOUR })) }));
      expect(of(dead, "closeRun")).toEqual([expect.objectContaining({ runId: late.id, outcome: "failed", detail: FIVE_HOUR })]);
      if (role.failedLine) expect(failures(dead).map((j) => j.text)).toEqual([expect.stringMatching(role.failedLine)]);
    });
  }
});
