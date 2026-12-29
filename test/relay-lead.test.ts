// Fork tests (FORK.md): the lead of an epic (PLG-85, design §16). An epic is not an executor's task;
// the relay starts its lead — the product of the epic's project — on each step: an epic in Todo
// (or plan remarks) → the plan, the plan approved → slicing. One lead per step, one retry.
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import { leadRunOf, leadRunReason, type LeadPhase } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { leadInstructions } from "../server/relay/prompts";
import type { RelayRun } from "../server/relay/state";

const NOW = Date.parse("2026-12-26T10:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;

function config(chainPatch: Record<string, unknown> = {}, top: Record<string, unknown> = {}): RelayConfig {
  const parsed = parseRelayConfig(
    JSON.stringify({
      version: 1,
      notifyCommand: ["notify", "{taskKey}", "{message}"],
      maxAgents: 3,
      urgentExtra: 1,
      ...top,
      chains: [
        {
          id: "factory",
          mode: "live",
          projects: ["PLG"],
          homeTask: "PLG-1",
          handoff: { preset: "Handoff", fallbackPreset: "Handoff B" },
          executors: { PLG: { preset: "Dev", fallbackPreset: "Dev B", reviewPresets: ["Review Codex", "Review Claude"] } },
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
  ...patch,
});

const home = () => task("PLG-1", { status: "backlog", title: "Home" });

function snap(patch: Partial<ChainSnapshot> & { tasks?: TaskView[]; cfg?: RelayConfig } = {}): ChainSnapshot {
  const cfg = patch.cfg ?? config();
  const tasks = patch.tasks ?? [];
  const h = patch.home === undefined ? tasks.find((t) => t.key === "PLG-1") ?? home() : patch.home;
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
      { id: "p-hb", name: "Handoff B", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-pr", name: "Product", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-pr-b", name: "Product B", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-dir", name: "Director", providerId: "claude", fallbackPresetIds: [] },
    ],
    reviewHeads: new Map(),
    dryRun: false,
    ...patch,
    tasks: all,
  } as ChainSnapshot;
}

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const relay = (body: string, createdAt = iso(MIN)) => comment({ kind: "system", authorName: "Эстафета", body, createdAt });
const statusTo = (status: string, createdAt: string) => comment({ kind: "system", authorName: "Tasks", body: `Status changed to ${status} by agent (x)`, createdAt });

const withProduct = () => config({ product: { preset: "Product", fallbackPreset: "Product B" } });
const epic = (patch: Partial<TaskView> = {}) => task("PLG-51", { labels: ["epic"], title: "Stats dashboard", ...patch });
const leadRun = (phase: LeadPhase, patch: Partial<RelayRun> = {}) =>
  run({ role: "product", taskId: "t-PLG-51", reason: leadRunReason("PLG", "t-PLG-51", phase), presetName: "Product", startedAt: iso(10 * MIN), ...patch });
const ended = (r: RelayRun, outcome: "reported" | "failed" = "reported"): RelayRun => ({ ...r, endedAt: iso(2 * MIN), outcome });
const launches = (actions: Action[]) => of(actions, "launchLead");

describe("epic lead: reading", () => {
  it("lead runs carry the project, the epic and the step; other reasons are not leads", () => {
    expect(leadRunReason("plg", "t1", "plan")).toBe("lead:PLG:t1:plan");
    expect(leadRunOf({ reason: "lead:PLG:t1:slice" })).toEqual({ prefix: "PLG", taskId: "t1", phase: "slice" });
    expect(leadRunOf({ reason: "product:PLG:t1" })).toBeNull();
    expect(leadRunOf({ reason: "urgent:product:PLG:t1" })).toBeNull();
    expect(leadRunOf({ reason: null })).toBeNull();
  });

  it("the prompt: «ведущий эпика KEY», the skill, the step; plan → In Review, slicing → sub-tasks", () => {
    const input = { chain: "factory", skill: "ahq-product", prefix: "PLG", key: "PLG-51", title: "Stats" };
    const plan = leadInstructions({ ...input, phase: "plan" });
    expect(plan).toContain("Ты — ведущий эпика PLG-51 «Stats» (продакт PLG)");
    expect(plan).toContain("`ahq-product`");
    expect(plan).toContain("paseo-tasks update PLG-51 --status in_review");
    expect(plan).toContain("Зона владельца: нет");
    expect(plan).not.toContain("paseo-tasks create");
    const slice = leadInstructions({ ...input, phase: "slice" });
    expect(slice).toContain("Шаг: нарезка");
    expect(slice).toContain("paseo-tasks create --parent PLG-51 --project PLG");
    // Back in slicing after an answer: the sub-tasks already there are not made again (review round 2).
    expect(slice).toContain("заново не заводи — дорежь только недостающие");
    expect(plan).not.toContain("дорежь");
    // PLG-153: the owner's zone does not hold the plan; its item is a sub-task with its own line.
    expect(plan).toContain("Зона владельца: да — п. N");
    expect(plan).toContain("план утверждает он, и с пунктами зоны владельца");
    expect(slice).toContain("в её описании отдельной строкой «Зона владельца: п. N — что решает владелец»");
  });
});

describe("epic lead: launches", () => {
  it("an epic in Todo without a lead → the product of its project leads it (plan); not an executor", () => {
    const actions = decide(snap({ cfg: withProduct(), tasks: [epic()] }));
    expect(launches(actions)).toEqual([expect.objectContaining({ taskId: "t-PLG-51", prefix: "PLG", phase: "plan", presetName: "Product", attempt: 1 })]);
    expect(of(actions, "launchExecutor")).toHaveLength(0);
    expect(of(actions, "notify")).toHaveLength(0);
  });

  it("several epics without a lead: the higher priority gets the last free seat", () => {
    const mail = task("PLG-50", { labels: ["epic"], priority: "medium" });
    const stats = epic({ priority: "high" });
    const actions = decide(snap({ cfg: withProduct(), tasks: [mail, stats], boardWorkingElsewhere: 2 }));
    expect(launches(actions)).toEqual([expect.objectContaining({ taskId: "t-PLG-51" })]);
  });

  it("waits on people or other work: question, owner, waiting, rethink — no lead; nor In Review, On Hold, Backlog, Done", () => {
    for (const labels of [["epic", "question"], ["epic", "owner"], ["epic", "waiting"], ["epic", "rethink"]]) {
      expect(launches(decide(snap({ cfg: withProduct(), tasks: [epic({ labels })] })))).toHaveLength(0);
    }
    for (const status of ["in_review", "on_hold", "backlog", "done"] as const) {
      expect(launches(decide(snap({ cfg: withProduct(), tasks: [epic({ status })] })))).toHaveLength(0);
    }
  });

  it("an epic In Progress with no step handed over (moved by hand) → no lead", () => {
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [epic({ status: "in_progress" })] })))).toHaveLength(0);
  });

  it("the lead at work → no second one, its seat counts in maxAgents; its turn ends → closed, archived, in the feed", () => {
    const r = leadRun("plan");
    const live = new Map([[r.agentId!, agent(r.agentId!)]]);
    const busy = decide(snap({ cfg: config({ product: { preset: "Product" }, concurrency: 3 }), tasks: [epic({ status: "in_progress" }), task("PLG-6"), task("PLG-7"), task("PLG-8")], openRuns: [r], live }));
    expect(launches(busy)).toHaveLength(0);
    // maxAgents 3, chain concurrency 3: the lead takes a seat — two executors, not three.
    expect(of(busy, "launchExecutor")).toHaveLength(2);

    const done = { ...r, lastTurn: "completed" as const, turns: 1 };
    const idle = new Map([[r.agentId!, agent(r.agentId!, "idle")]]);
    const closing = decide(snap({ cfg: withProduct(), tasks: [epic({ status: "in_review" })], openRuns: [done], live: idle }));
    expect(of(closing, "closeRun")[0]).toMatchObject({ runId: r.id, outcome: "reported" });
    expect(of(closing, "archiveAgent")[0]).toMatchObject({ agentId: r.agentId, archiveOwnWorkspace: false });
    expect(of(closing, "journal").find((j) => j.event === "run")?.text).toBe("Ведущий эпика PLG-51 закончил ход (план): эпик In Review.");
    expect(launches(closing)).toHaveLength(0);
  });

  it("the plan step ended without the epic In Review and without a question → one decision for the director, no new lead", () => {
    const r = { ...leadRun("plan"), lastTurn: "completed" as const, turns: 1 };
    const idle = new Map([[r.agentId!, agent(r.agentId!, "idle")]]);
    const actions = decide(snap({ cfg: withProduct(), tasks: [epic({ status: "in_progress" })], openRuns: [r], live: idle }));
    expect(of(actions, "notify")).toEqual([expect.objectContaining({ channel: "decision", taskKey: "PLG-51", message: expect.stringContaining("ведущий эпика закончил ход без плана на утверждении") })]);
    // Next pass: the run is over, the step had its lead.
    const after = decide(snap({ cfg: withProduct(), tasks: [epic({ status: "in_progress" })], taskRuns: new Map([["t-PLG-51", [ended(r)]]]) }));
    expect(launches(after)).toHaveLength(0);
    // Asked a question instead: no decision from the lead's end (the question goes its own way).
    const asked = decide(snap({ cfg: withProduct(), tasks: [epic({ status: "in_progress", labels: ["epic", "question"] })], openRuns: [r], live: idle }));
    expect(of(asked, "notify").filter((n) => n.message.includes("без плана"))).toHaveLength(0);
  });

  it("a failed lead is retried once on the fallback preset; a second failure goes to the director", () => {
    const first = ended(leadRun("plan"), "failed");
    const retry = decide(snap({ cfg: withProduct(), tasks: [epic({ status: "in_progress" })], taskRuns: new Map([["t-PLG-51", [first]]]) }));
    expect(launches(retry)).toEqual([expect.objectContaining({ phase: "plan", presetName: "Product B", attempt: 2 })]);
    const second = ended(leadRun("plan", { presetName: "Product B", startedAt: iso(5 * MIN) }), "failed");
    const twice = decide(snap({ cfg: withProduct(), tasks: [epic({ status: "in_progress" })], taskRuns: new Map([["t-PLG-51", [first, second]]]) }));
    expect(launches(twice)).toHaveLength(0);
    expect(of(twice, "notify")).toEqual([expect.objectContaining({ channel: "decision", message: expect.stringContaining("ведущий эпика дважды не справился (план)") })]);
  });

  it("the plan approved → the lead slices; remarks → the plan again; each step once", () => {
    const planned = ended(leadRun("plan", { startedAt: iso(60 * MIN) }));
    const approved = epic({ status: "in_progress", comments: [relay("Эстафета: план одобрен (директор) 2026-12-26. Ведущему: строка в журнал решений, режь подзадачи по плану.", iso(5 * MIN))] });
    const runs = new Map([["t-PLG-51", [planned]]]);
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [approved], taskRuns: runs })))).toEqual([expect.objectContaining({ phase: "slice", attempt: 1 })]);
    const sliced = ended(leadRun("slice", { startedAt: iso(4 * MIN) }));
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [approved], taskRuns: new Map([["t-PLG-51", [planned, sliced]]]) })))).toHaveLength(0);

    const remarks = epic({ status: "in_progress", comments: [relay("Эстафета: правки к плану (директор, комментарий c-1). Ведущему: переделай план и верни эпик в In Review.", iso(5 * MIN))] });
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [remarks], taskRuns: runs })))).toEqual([expect.objectContaining({ phase: "plan", attempt: 1 })]);
    // The same words from an agent are not the relay's hand-over.
    const forged = epic({ status: "in_progress", comments: [comment({ body: "Эстафета: план одобрен", createdAt: iso(5 * MIN) })] });
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [forged], taskRuns: runs })))).toHaveLength(0);
  });

  it("an epic returned to Todo after an earlier lead → a new plan step", () => {
    const old = ended(leadRun("plan", { startedAt: iso(50 * MIN) }));
    const back = epic({ comments: [statusTo("Todo", iso(10 * MIN))] });
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [back], taskRuns: new Map([["t-PLG-51", [old]]]) })))).toEqual([expect.objectContaining({ phase: "plan", attempt: 1 })]);
  });

  it("pause and maxAgents hold the lead; without presets.product → an error and a decision, no launch", () => {
    const paused = { ...snap().state, paused: true };
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [epic()], state: paused })))).toHaveLength(0);
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [epic()], boardWorkingElsewhere: 3 })))).toHaveLength(0);
    const none = decide(snap({ tasks: [epic()] }));
    expect(launches(none)).toHaveLength(0);
    expect(of(none, "journal").find((j) => j.event === "error")?.text).toBe("PLG-51: эпику нужен ведущий, а заготовки продакта нет (presets.product).");
    expect(of(none, "notify")).toEqual([expect.objectContaining({ channel: "decision", message: expect.stringContaining("эпику нужен ведущий, а продакта нет") })]);
  });

  it("the handoff that names an epic first is told why: the relay starts its lead", () => {
    const h = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "completed", turns: 1, lastMessage: "Первой: PLG-51 — ключевой результат 3.4" });
    const actions = decide(snap({ cfg: withProduct(), tasks: [epic()], openRuns: [h], live: new Map([[h.agentId!, agent(h.agentId!, "idle")]]) }));
    expect(of(actions, "journal").find((j) => j.event === "choice")?.text).toContain("это эпик — его ведущего запускает эстафета");
    expect(launches(actions)).toHaveLength(1);
  });
});

// PLG-85 review round 1: the lead that asked «Вопрос:» (+ question) ended its turn; the answer up the
// ladder must bring it back to the same step, or the epic stands In Progress with nobody to start it.
describe("epic lead: a question in the step", () => {
  const labels = (list: string, createdAt: string, by = "agent (x)") => comment({ kind: "system", authorName: "Tasks", body: `Labels changed to ${list} by ${by}`, createdAt });
  const planRun = () => ended(leadRun("plan", { startedAt: iso(30 * MIN) }));
  // Todo → In Progress (the lead's launch), the lead asks and ends its turn.
  const askedEpic = (withLabel: boolean, extra: CommentView[] = []) =>
    epic({
      status: "in_progress",
      labels: withLabel ? ["epic", "question"] : ["epic"],
      comments: [
        statusTo("Todo", iso(60 * MIN)),
        statusTo("In Progress", iso(30 * MIN)),
        comment({ body: "Вопрос: внешний сервис для графиков или свой? Рекомендую свой.", createdAt: iso(20 * MIN) }),
        labels("epic, question", iso(20 * MIN)),
        ...extra,
      ],
    });
  const director = (createdAt = iso(5 * MIN)) => comment({ body: "Директор: свой, без внешних сервисов.", createdAt });

  it("answered by the director («Директор: …») → question off, one lead on the same step (plan); the next pass — none", () => {
    const runs = new Map([["t-PLG-51", [planRun()]]]);
    const actions = decide(snap({ cfg: withProduct(), tasks: [askedEpic(true, [director()])], taskRuns: runs }));
    expect(launches(actions)).toEqual([expect.objectContaining({ taskId: "t-PLG-51", phase: "plan", presetName: "Product", attempt: 1 })]);
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: "t-PLG-51", removeLabels: ["question"] })]);
    expect(of(actions, "journal").find((j) => j.event === "status")?.text).toBe("PLG-51: ответ (директор) на вопрос ведущего эпика — question снята, ведущий снова на шаг.");
    // The question is answered: no notice for the director.
    expect(of(actions, "notify")).toHaveLength(0);

    // The label already off (the relay took it, or the director did): the same one launch.
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [askedEpic(false, [director()])], taskRuns: runs })))).toEqual([expect.objectContaining({ phase: "plan" })]);

    // The lead came back and ended its turn: no second launch on the same answer.
    const again = ended(leadRun("plan", { startedAt: iso(4 * MIN) }));
    const after = decide(snap({ cfg: withProduct(), tasks: [askedEpic(false, [director()])], taskRuns: new Map([["t-PLG-51", [planRun(), again]]]) }));
    expect(launches(after)).toHaveLength(0);
  });

  it("not answered → no lead, the question goes to the director; the product's own words are not an answer", () => {
    const runs = new Map([["t-PLG-51", [planRun()]]]);
    const waiting = decide(snap({ cfg: withProduct(), tasks: [askedEpic(true)], taskRuns: runs }));
    expect(launches(waiting)).toHaveLength(0);
    expect(of(waiting, "notify")).toEqual([expect.objectContaining({ channel: "decision", message: expect.stringContaining("вопрос ведущего эпика — решает директор") })]);
    const self = comment({ body: "Продакт: жду директора.", createdAt: iso(5 * MIN) });
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [askedEpic(true, [self])], taskRuns: runs })))).toHaveLength(0);
  });

  it("the owner's answer, or the label taken off by a person → the lead again; taken off by the relay alone → no", () => {
    const runs = new Map([["t-PLG-51", [planRun()]]]);
    const owner = comment({ kind: "user", authorName: "You", body: "Свой.", createdAt: iso(5 * MIN) });
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [askedEpic(true, [owner])], taskRuns: runs })))).toEqual([expect.objectContaining({ phase: "plan" })]);
    const byHand = labels("epic", iso(5 * MIN), "You");
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [askedEpic(false, [byHand])], taskRuns: runs })))).toEqual([expect.objectContaining({ phase: "plan" })]);
    const byRelay = labels("epic", iso(5 * MIN), "Эстафета");
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [askedEpic(false, [byRelay])], taskRuns: runs })))).toHaveLength(0);
  });

  it("a question while slicing → the answer brings the lead back to slicing", () => {
    const planned = ended(leadRun("plan", { startedAt: iso(90 * MIN) }));
    const slicing = ended(leadRun("slice", { startedAt: iso(30 * MIN) }));
    const sliceEpic = epic({
      status: "in_progress",
      labels: ["epic", "question"],
      comments: [
        statusTo("Todo", iso(120 * MIN)),
        relay("Эстафета: план одобрен (директор) 2026-12-26. Ведущему: строка в журнал решений, режь подзадачи по плану.", iso(40 * MIN)),
        comment({ body: "Вопрос: PLG-50 и PLG-51 делят общий модуль — резать его отдельной подзадачей?", createdAt: iso(20 * MIN) }),
        labels("epic, question", iso(20 * MIN)),
        director(),
      ],
    });
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [sliceEpic], taskRuns: new Map([["t-PLG-51", [planned, slicing]]]) })))).toEqual([
      expect.objectContaining({ phase: "slice", attempt: 1 }),
    ]);
  });

  // Review round 2: a question that is not the lead's — asked after the step is over — starts nothing.
  const HOUR = 60 * MIN;
  const slicedEpic = (extra: CommentView[], labelList = ["epic"]) =>
    epic({
      status: "in_progress",
      labels: labelList,
      comments: [
        statusTo("Todo", iso(72 * HOUR)),
        relay("Эстафета: план одобрен (директор) 2026-12-24. Ведущему: строка в журнал решений, режь подзадачи по плану.", iso(48 * HOUR)),
        ...extra,
      ],
    });
  const slicedRuns = () =>
    new Map([
      [
        "t-PLG-51",
        [
          ended(leadRun("plan", { startedAt: iso(70 * HOUR) })),
          { ...leadRun("slice", { startedAt: iso(48 * HOUR - 5 * MIN) }), endedAt: iso(47 * HOUR), outcome: "reported" as const },
        ],
      ],
    ]);
  const subtasks = () => [task("PLG-90", { status: "todo", title: "Stats: API" }), task("PLG-91", { status: "todo", title: "Stats: charts" })];

  it("a sliced epic: someone's «Вопрос:» + question long after the slicing, then «Директор: …» → no lead", () => {
    const question = [
      comment({ authorName: "agent (y)", body: "Вопрос: сдвигаем срок KR 3.4?", createdAt: iso(HOUR) }),
      labels("epic, question", iso(HOUR), "agent (y)"),
      comment({ body: "Директор: нет, срок прежний.", createdAt: iso(30 * MIN) }),
    ];
    for (const list of [["epic", "question"], ["epic"]]) {
      const actions = decide(snap({ cfg: withProduct(), tasks: [slicedEpic(question, list), ...subtasks()], taskRuns: slicedRuns() }));
      expect(launches(actions)).toHaveLength(0);
      expect(of(actions, "journal").some((j) => j.text.includes("на вопрос ведущего эпика"))).toBe(false);
    }
  });

  it("a sliced epic: a person puts question on and takes it off → no lead", () => {
    const byHand = [labels("epic, question", iso(HOUR), "You"), labels("epic", iso(30 * MIN), "You")];
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [slicedEpic(byHand), ...subtasks()], taskRuns: slicedRuns() })))).toHaveLength(0);
  });

  it("the lead came back after the answer and its launch failed → the retry on the same step", () => {
    const runs = new Map([["t-PLG-51", [ended(leadRun("plan", { startedAt: iso(30 * MIN) })), { ...leadRun("plan", { startedAt: iso(4 * MIN) }), endedAt: iso(3 * MIN), outcome: "failed" as const }]]]);
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [askedEpic(false, [director()])], taskRuns: runs })))).toEqual([expect.objectContaining({ phase: "plan", attempt: 2 })]);
  });
});

// PLG-154: PLG-19 and PLG-51 on 28.12 — the director moved the epics In Progress by hand on the
// owner's word and took approve off; no lead, no sub-tasks, nothing in the feed for 13 hours.
describe("epic lead: an epic In Progress with nothing moving (PLG-154)", () => {
  const HOUR = 60 * MIN;
  const ZONE = "## План\n1. Лимит DST\n5. Разовая чистка (зона владельца)\n## Журнал решений";
  const director = (body: string, createdAt: string) => comment({ kind: "agent", authorName: "agent (dir)", threadId: "dir", body, createdAt });
  const labelsBy = (list: string, createdAt: string, by: string) => comment({ kind: "system", authorName: by === "Эстафета" ? "Эстафета" : "Tasks", body: `Labels changed to ${list} by ${by}`, createdAt });
  const planRun = (): RelayRun => ({ ...ended(leadRun("plan", { startedAt: iso(26 * HOUR) })), endedAt: iso(26 * HOUR - 3 * MIN) });
  // Todo → the lead's plan → In Review + approve; nobody answered in the epic (the owner said it to the director).
  const reviewed = (): CommentView[] => [
    statusTo("Todo", iso(27 * HOUR)),
    statusTo("In Review", iso(26 * HOUR - 3 * MIN)),
    labelsBy("approve, epic", iso(26 * HOUR - 2 * MIN), "Эстафета"),
  ];
  const directorYes = () => director("Директор: да. План одобряю.", iso(22 * HOUR));
  // The director, on the owner's word: In Progress by hand, approve off.
  // approveOff: the director took approve off — that approves the plan (owner's zone or not, PLG-153).
  const byHand = (record: string | null, movedAgo = HOUR, approveOff = true): CommentView[] => [
    ...(record ? [director(record, iso(movedAgo + 1000))] : []),
    statusTo("In Progress", iso(movedAgo)),
    ...(approveOff ? [labelsBy("epic", iso(movedAgo), "agent (dir)")] : []),
  ];
  const stood = (extra: CommentView[], patch: Partial<TaskView> = {}) => epic({ status: "in_progress", description: ZONE, comments: [...reviewed(), ...extra], ...patch });
  const oldSub = () => task("PLG-4", { status: "backlog", parentId: "t-PLG-51", createdAt: iso(40 * HOUR), updatedAt: iso(30 * HOUR) });
  const runs = () => new Map([["t-PLG-51", [planRun()]]]);

  it("the owner's «да» recorded («Владелец DD.MM: …») → the relay's hand-over and the lead slices, a line in the feed", () => {
    const e = stood(byHand("Владелец 28.12: «да» на правило AUT-3 — пункт зоны владельца не держит весь эпик. Принял: план идёт в работу."));
    const actions = decide(snap({ cfg: withProduct(), tasks: [e, oldSub()], taskRuns: runs() }));
    const comments = of(actions, "comment").filter((c) => c.taskId === "t-PLG-51");
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toMatch(/^Эстафета: план одобрен \(владелец\)/);
    expect(comments[0]!.body).toContain("режь подзадачи по плану");
    expect(launches(actions)).toEqual([expect.objectContaining({ taskId: "t-PLG-51", phase: "slice", attempt: 1, presetName: "Product" })]);
    // The hand-over is acted on before the launch: the run starts after it.
    expect(actions.findIndex((a) => a.kind === "comment" && a.taskId === "t-PLG-51")).toBeLessThan(actions.findIndex((a) => a.kind === "launchLead"));
    expect(of(actions, "journal").find((j) => j.taskId === "t-PLG-51" && j.event === "status")?.text).toBe("PLG-51: эпик In Progress 60 мин без ведущего и открытых подзадач, план одобрен (владелец) — ведущий на нарезку.");
    expect(of(actions, "notify")).toHaveLength(0);
    // The home task as a sub-task (PLG-19 has PLG-4): the journal written there every pass is no activity.
    const homeSub = task("PLG-1", { status: "backlog", title: "Home", parentId: "t-PLG-51", updatedAt: iso(MIN) });
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [e, homeSub], taskRuns: runs() })))).toEqual([expect.objectContaining({ phase: "slice" })]);
    // An ordinary sub-task changed a minute ago: not quiet yet.
    expect(launches(decide(snap({ cfg: withProduct(), tasks: [e, { ...oldSub(), updatedAt: iso(MIN) }], taskRuns: runs() })))).toHaveLength(0);

    // Next pass: the hand-over is there and the slicing lead at work → nothing new.
    const handed = stood([...byHand("Владелец 28.12: «да»."), relay(comments[0]!.body, iso(MIN))]);
    const slice = leadRun("slice", { startedAt: iso(MIN) });
    const next = decide(snap({ cfg: withProduct(), tasks: [handed, oldSub()], taskRuns: runs(), openRuns: [slice], live: new Map([[slice.agentId!, agent(slice.agentId!)]]) }));
    expect(launches(next)).toHaveLength(0);
    expect(of(next, "comment").filter((c) => c.taskId === "t-PLG-51")).toHaveLength(0);
    expect(of(next, "notify")).toHaveLength(0);
  });

  it("the director's «да» on a plan without the owner's zone, approve taken off by hand → the lead slices", () => {
    const e = epic({ status: "in_progress", description: "## План\n1. Лимит DST\n## Журнал решений", comments: [...reviewed(), directorYes(), ...byHand(null)] });
    const actions = decide(snap({ cfg: withProduct(), tasks: [e], taskRuns: runs() }));
    expect(of(actions, "comment")[0]!.body).toMatch(/^Эстафета: план одобрен \(директор\)/);
    expect(launches(actions)).toEqual([expect.objectContaining({ phase: "slice" })]);
  });

  it("PLG-153: the director's «да» on a plan with the owner's zone (PLG-19 on 27.12) → approved, the lead slices", () => {
    const e = stood([directorYes(), ...byHand(null)]);
    const actions = decide(snap({ cfg: withProduct(), tasks: [e, oldSub()], taskRuns: runs() }));
    expect(of(actions, "comment").filter((c) => c.taskId === "t-PLG-51")[0]!.body).toMatch(/^Эстафета: план одобрен \(директор\)/);
    expect(launches(actions)).toEqual([expect.objectContaining({ taskId: "t-PLG-51", phase: "slice" })]);
    expect(of(actions, "notify")).toHaveLength(0);
  });

  it("no approval seen → one decision for the director, a line in the feed, no lead; the same key on the next pass", () => {
    const e = stood(byHand(null, HOUR, false));
    const taskRuns = runs();
    const actions = decide(snap({ cfg: withProduct(), tasks: [e, oldSub()], taskRuns }));
    expect(launches(actions)).toHaveLength(0);
    expect(of(actions, "comment").filter((c) => c.taskId === "t-PLG-51")).toHaveLength(0);
    const notices = of(actions, "notify");
    expect(notices).toEqual([expect.objectContaining({ channel: "decision", taskKey: "PLG-51", message: expect.stringContaining("эпик в работе без одобренного плана и без подзадач. Одобрить: «Директор: да» в эпике (пункты зоны владельца план не держат") })]);
    expect(notices[0]!.message).toContain("«Владелец ДД.ММ: да»");
    const line = of(actions, "journal").find((j) => j.taskId === "t-PLG-51" && j.event === "note");
    expect(line?.text).toBe("PLG-51: эпик In Progress 60 мин без ведущего и открытых подзадач — одобренного плана не видно; директору.");
    // Ten minutes later: the same once-keys, so one notice and one line in all.
    const later = decide(snap({ cfg: withProduct(), tasks: [e, oldSub()], taskRuns, now: NOW + 10 * MIN }));
    expect(of(later, "notify")[0]!.onceKey).toBe(notices[0]!.onceKey);
    expect(of(later, "journal").find((j) => j.event === "note")!.onceKey).toBe(line!.onceKey);
    // «Владелец 28.12 (в разговоре с директором): …» is no record (PLG-132): still the decision.
    const remark = stood(byHand("Владелец 28.12 (в разговоре с директором): «да» на состав данных.", HOUR, false));
    expect(of(decide(snap({ cfg: withProduct(), tasks: [remark], taskRuns: runs() })), "notify")).toHaveLength(1);
  });

  it("less than 30 minutes, an open sub-task, an agent at work, question/owner/waiting → nothing", () => {
    const quiet = (patch: Partial<ChainSnapshot> & { tasks: TaskView[] }) => {
      const actions = decide(snap({ cfg: withProduct(), taskRuns: runs(), ...patch }));
      // Other notices (the epic's own question goes up the ladder) are not this rule's.
      const idle = of(actions, "notify").filter((n) => n.onceKey.startsWith("notify:epic-idle:"));
      return [...launches(actions), ...idle, ...of(actions, "journal").filter((j) => j.onceKey?.startsWith("epic-idle")), ...of(actions, "comment").filter((c) => c.taskId === "t-PLG-51")];
    };
    const record = "Владелец 28.12: «да».";
    expect(quiet({ tasks: [stood(byHand(record, 20 * MIN))] })).toHaveLength(0);
    expect(quiet({ tasks: [stood(byHand(null, 20 * MIN))] })).toHaveLength(0);
    for (const status of ["todo", "in_progress", "in_review", "on_hold"] as const) {
      expect(quiet({ tasks: [stood(byHand(null)), task("PLG-60", { status, parentId: "t-PLG-51" })] })).toHaveLength(0);
    }
    const talking = stood(byHand(null), { threads: [{ threadId: "dir-chat", liveStatus: "running", workspaceId: null, presetName: null, attachedAt: iso(HOUR) }] });
    expect(quiet({ tasks: [talking], live: new Map([["dir-chat", agent("dir-chat")]]) })).toHaveLength(0);
    for (const labels of [["epic", "question"], ["epic", "owner"], ["epic", "waiting"]]) {
      expect(quiet({ tasks: [stood(byHand(null), { labels })] })).toHaveLength(0);
    }
  });

  it("sliced, all sub-tasks closed → the final step (PLG-158); after it the epic still In Progress → one decision; the lead's own end is not told twice", () => {
    const handover = relay("Эстафета: план одобрен (владелец) 2026-12-25. Ведущему: строка в журнал решений, режь подзадачи по плано.", iso(10 * HOUR));
    const sliced: RelayRun = { ...ended(leadRun("slice", { startedAt: iso(10 * HOUR - MIN) })), endedAt: iso(10 * HOUR - 5 * MIN) };
    const e = stood([...byHand("Владелец 28.12: «да».", 11 * HOUR), handover]);
    const subs = [task("PLG-60", { status: "done", parentId: "t-PLG-51", createdAt: iso(10 * HOUR - 3 * MIN), updatedAt: iso(2 * HOUR) })];
    // The relay leads the epic and every sub-task is closed: its lead gets the final step first.
    const before = decide(snap({ cfg: withProduct(), tasks: [e, ...subs], taskRuns: new Map([["t-PLG-51", [planRun(), sliced]]]) }));
    expect(launches(before)).toEqual([expect.objectContaining({ phase: "final", attempt: 1 })]);
    expect(of(before, "notify")).toHaveLength(0);
    // The final turn ended 80 minutes ago and the epic is still In Progress: the director is told.
    const final: RelayRun = { ...ended(leadRun("final", { startedAt: iso(90 * MIN) })), endedAt: iso(80 * MIN) };
    const actions = decide(snap({ cfg: withProduct(), tasks: [e, ...subs], taskRuns: new Map([["t-PLG-51", [planRun(), sliced, final]]]) }));
    expect(launches(actions)).toHaveLength(0);
    expect(of(actions, "notify")).toEqual([expect.objectContaining({ message: expect.stringContaining("план одобрен (владелец) и нарезан, все подзадачи закрыты") })]);
    // The slicing lead made nothing: the same notice, «передан ведущему, а подзадач нет».
    const empty = decide(snap({ cfg: withProduct(), tasks: [e], taskRuns: new Map([["t-PLG-51", [planRun(), sliced]]]) }));
    expect(of(empty, "notify")[0]!.message).toContain("передан ведущему, а подзадач нет");
    expect(of(actions, "journal").find((j) => j.event === "note")?.text).toContain("план одобрен и нарезан, подзадачи закрыты");
    expect(of(empty, "journal").find((j) => j.event === "note")?.text).toContain("план одобрен и передан ведущему, подзадач нет");
    // A plan lead in this stint that ended without In Review, or a failed lead: their own notices said it.
    const noPlan = ended(leadRun("plan", { startedAt: iso(50 * MIN), endedAt: iso(40 * MIN) }));
    const failed = ended(leadRun("slice", { startedAt: iso(50 * MIN), endedAt: iso(40 * MIN) }), "failed");
    for (const last of [noPlan, { ...failed, endedAt: iso(40 * MIN) }]) {
      const e2 = stood(byHand(null));
      expect(of(decide(snap({ cfg: withProduct(), tasks: [e2], taskRuns: new Map([["t-PLG-51", [planRun(), { ...last, endedAt: iso(40 * MIN) }]]]) })), "notify").filter((n) => n.message.includes("без ведущего") || n.message.includes("без одобренного"))).toHaveLength(0);
    }
  });
});
