// Fork tests (FORK.md): an acceptance wakes the director at once (PLG-300, owner 01.01.2027) — the
// reviewer's verdict «приёмка владельца», an epic plan for approval, the lead's «Вопрос: директору —
// приёмка эпика» + question start the director as on an urgent case, one launch per case, no second
// director while one of the relay's is at work.
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import { approveRunOf, approveRunReason, EPIC_ACCEPTANCE_LINE, urgentRunReason } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { approveDirectorInstructions } from "../server/relay/prompts";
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
      { id: "p-dir-b", name: "Director B", providerId: "codex", fallbackPresetIds: [] },
    ],
    reviewHeads: new Map(),
    dryRun: false,
    ...patch,
    tasks: all,
  } as ChainSnapshot;
}

// The pass summary (for `relay status`) closes every decision; tests read the rest.
const kinds = (actions: Action[]) => actions.filter((a) => a.kind !== "summary").map((a) => a.kind);
const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);


const sys = (body: string, createdAt: string) => comment({ kind: "system", authorName: "Tasks", body, createdAt });
const director = (body: string, createdAt = iso(MIN)) => comment({ kind: "agent", authorName: "agent (dir)", threadId: "dir", body, createdAt });
const owner = (body: string, createdAt = iso(MIN)) => comment({ kind: "user", authorName: "You", body, createdAt });
const notices = (actions: Action[]) => of(actions, "notify").map((n) => n.message).join("\n");


const withDirector = (top: Record<string, unknown> = {}) => config({ product: { preset: "Product" }, director: { preset: "Director", fallbackPreset: "Director B", directory: "/hq" } }, top);
const inReviewSys = () => sys("Status changed to In Review by agent (a-x)", iso(30 * MIN));
const reviewerRun = (patch: Partial<RelayRun> = {}) => run({ role: "reviewer", taskId: "t-PLG-5", startedAt: iso(20 * MIN), ...patch });
const verdict = (r: RelayRun) => comment({ threadId: r.agentId, authorName: "agent (rev)", body: "Экраны сверил.\nВердикт: приёмка владельца — экраны видят пользователи", createdAt: iso(2 * MIN) });
const inReview = (comments: CommentView[] = [], patch: Partial<TaskView> = {}) => task("PLG-5", { status: "in_review", comments: [inReviewSys(), ...comments], ...patch });
// The reviewer ended with «приёмка владельца» on an earlier pass: approve set, nobody has answered.
const judged = (patch: Partial<RelayRun> = {}) => ({ ...reviewerRun(), endedAt: iso(10 * MIN), outcome: "owner" as const, detail: "экраны видят пользователи", ...patch });
const approveRun = (caseKey: string, patch: Partial<RelayRun> = {}) =>
  run({ role: "director", taskId: "t-PLG-5", reason: approveRunReason("PLG", "t-PLG-5", caseKey), presetName: "Director", startedAt: iso(5 * MIN), ...patch });
const ended = (r: RelayRun, outcome: "reported" | "failed" = "reported"): RelayRun => ({ ...r, endedAt: iso(MIN), outcome });
const launches = (actions: Action[]) => of(actions, "launchApprove");

describe("acceptance: reading", () => {
  it("run reasons carry the project, the task and the case", () => {
    expect(approveRunReason("plg", "t1", "plan:2027-01-01T01:02:03.000Z")).toBe("approve:PLG:t1:plan:2027-01-01T01:02:03.000Z");
    expect(approveRunOf({ reason: "approve:PLG:t1:plan:2027-01-01T01:02:03.000Z" })).toEqual({ prefix: "PLG", taskId: "t1", caseKey: "plan:2027-01-01T01:02:03.000Z" });
    expect(approveRunOf({ reason: urgentRunReason("director", "PLG", "t1") })).toBeNull();
    expect(approveRunOf({ reason: null })).toBeNull();
  });

  it("«Вопрос: директору — приёмка эпика» is the lead's acceptance question; other questions are not", () => {
    expect(EPIC_ACCEPTANCE_LINE.test("Вопрос: директору — приёмка эпика: экраны готовы")).toBe(true);
    expect(EPIC_ACCEPTANCE_LINE.test("**Вопрос:** директору - приёмка эпика PLG-9")).toBe(true);
    expect(EPIC_ACCEPTANCE_LINE.test("Вопрос: директору — порядок подзадач")).toBe(false);
    expect(EPIC_ACCEPTANCE_LINE.test("Вопрос: продакту — приёмка эпика")).toBe(false);
  });

  it("the prompt: «Приёмка KEY: реши по навыку ahq-director — своё реши, приёмку владельца отправь сразу»", () => {
    const text = approveDirectorInstructions({ chain: "factory", prefix: "PLG", key: "PLG-5", title: "Экраны", status: "In Review", what: "вердикт проверяющего «приёмка владельца»", detail: "Проверяющий: Вердикт: приёмка владельца", epic: false });
    expect(text).toContain("Приёмка PLG-5: реши по навыку `ahq-director` — своё реши, приёмку владельца отправь сразу");
    expect(text).toContain("не дожидаясь прохода по расписанию");
    expect(text).toContain("`ahq-notify-owner`");
    expect(text).toContain("Директор: приёмка ушла владельцу");
    expect(text).toContain("--status done --remove-label approve");
    const plan = approveDirectorInstructions({ chain: "factory", prefix: "PLG", key: "PLG-9", title: "Эпик", status: "In Review", what: "план эпика", detail: null, epic: true });
    expect(plan).toContain("«Директор: да» в PLG-9 одобряет план");
    expect(plan).not.toContain("--remove-label approve");
  });
});

describe("acceptance: the director at once", () => {
  it("the reviewer's verdict «приёмка владельца» → the director in the same pass, beside the notice; approve set", () => {
    const r = reviewerRun();
    const actions = decide(snap({ cfg: withDirector(), tasks: [inReview([verdict(r)])], openRuns: [r] }));
    expect(of(actions, "setStatus")[0]!.addLabels).toEqual(["approve"]);
    expect(of(actions, "notify")).toEqual([expect.objectContaining({ channel: "decision", message: expect.stringContaining("приёмка: решает директор") })]);
    expect(launches(actions)).toEqual([
      expect.objectContaining({ taskId: "t-PLG-5", prefix: "PLG", presetName: "Director", caseKey: `review:${r.id}`, attempt: 1, onceKey: `approve-launch:t-PLG-5:review:${r.id}:1`, what: expect.stringContaining("вердикт проверяющего «приёмка владельца» — экраны видят пользователи"), detail: expect.stringContaining("Экраны сверил.") }),
    ]);
    // Nothing to the owner from the relay, no urgent launch.
    expect(of(actions, "launchUrgent")).toHaveLength(0);
  });

  it("a verdict from an earlier pass still waiting (approve, no answer) → the director; an answer or «Директор: …» → nobody", () => {
    const j = judged();
    const taskRuns = new Map([["t-PLG-5", [j]]]);
    const waiting = decide(snap({ cfg: withDirector(), tasks: [inReview([], { labels: ["approve"] })], taskRuns }));
    expect(launches(waiting)).toEqual([expect.objectContaining({ caseKey: `review:${j.id}`, attempt: 1 })]);
    const sent = decide(snap({ cfg: withDirector(), tasks: [inReview([director("Директор: приёмка ушла владельцу 01.01 10:05")], { labels: ["approve"] })], taskRuns }));
    expect(launches(sent)).toHaveLength(0);
    const yes = decide(snap({ cfg: withDirector(), tasks: [inReview([owner("Да")], { labels: ["approve"] })], taskRuns }));
    expect(launches(yes)).toHaveLength(0);
    expect(of(yes, "setStatus")[0]).toMatchObject({ status: "done" });
  });

  it("the next pass does not start a second director on the same case: at work, done, or failed once → the fallback only", () => {
    const j = judged();
    const caseKey = `review:${j.id}`;
    const tasks = [inReview([], { labels: ["approve"] })];
    const d = approveRun(caseKey);
    const atWork = decide(snap({ cfg: withDirector(), tasks, taskRuns: new Map([["t-PLG-5", [j]]]), openRuns: [d], live: new Map([[d.agentId!, agent(d.agentId!)]]) }));
    expect(launches(atWork)).toHaveLength(0);
    const done = decide(snap({ cfg: withDirector(), tasks, taskRuns: new Map([["t-PLG-5", [j, ended(d)]]]) }));
    expect(launches(done)).toHaveLength(0);
    const failedOnce = decide(snap({ cfg: withDirector(), tasks, taskRuns: new Map([["t-PLG-5", [j, ended(d, "failed")]]]) }));
    expect(launches(failedOnce)).toEqual([expect.objectContaining({ caseKey, attempt: 2, presetName: "Director B", onceKey: `approve-launch:t-PLG-5:${caseKey}:2` })]);
    // Two failures → an error line in the feed, no third launch.
    const d2 = approveRun(caseKey, { startedAt: iso(3 * MIN) });
    const twice = decide(snap({ cfg: withDirector(), tasks, taskRuns: new Map([["t-PLG-5", [j, ended(d, "failed"), ended(d2, "failed")]]]) }));
    expect(launches(twice)).toHaveLength(0);
    expect(of(twice, "journal").find((x) => x.event === "error")?.text).toMatch(/^Приёмка PLG-5: директор не запущен — директор дважды не справился/);
  });

  it("the relay's director at work (urgent or another acceptance) → no second one; after its turn the case gets its launch", () => {
    const j = judged();
    const tasks = [inReview([], { labels: ["approve"] }), task("PLG-7", { status: "in_progress", labels: ["urgent"] })];
    const busy = run({ role: "director", taskId: "t-PLG-7", reason: urgentRunReason("director", "PLG", "t-PLG-7"), presetName: "Director", startedAt: iso(2 * MIN) });
    const live = new Map([[busy.agentId!, agent(busy.agentId!)]]);
    const waits = decide(snap({ cfg: withDirector(), tasks, taskRuns: new Map([["t-PLG-5", [j]]]), openRuns: [busy], live }));
    expect(launches(waits)).toHaveLength(0);
    expect(of(waits, "journal").find((x) => x.taskId === "t-PLG-5")?.text).toContain("Приёмка PLG-5: директор эстафеты уже работает — второго не запускаю");
    // Another acceptance's director at work — the same.
    const other = run({ role: "director", taskId: "t-PLG-7", reason: approveRunReason("PLG", "t-PLG-7", "review:r-x"), presetName: "Director", startedAt: iso(2 * MIN) });
    const waits2 = decide(snap({ cfg: withDirector(), tasks, taskRuns: new Map([["t-PLG-5", [j]]]), openRuns: [other], live: new Map([[other.agentId!, agent(other.agentId!)]]) }));
    expect(launches(waits2)).toHaveLength(0);
    // Its turn ended: closed in this pass, the case starts on the same pass.
    const finished = { ...busy, lastTurn: "completed" as const, turns: 1 };
    const after = decide(snap({ cfg: withDirector(), tasks, taskRuns: new Map([["t-PLG-5", [j]]]), openRuns: [finished], live: new Map([[busy.agentId!, agent(busy.agentId!, "idle")]]) }));
    expect(of(after, "closeRun")[0]).toMatchObject({ runId: busy.id, outcome: "reported" });
    expect(launches(after)).toEqual([expect.objectContaining({ taskId: "t-PLG-5" })]);
    // Two acceptances in one pass: one director, the other waits for it.
    const k = { ...judged(), taskId: "t-PLG-6" };
    const two = decide(snap({ cfg: withDirector(), tasks: [inReview([], { labels: ["approve"] }), task("PLG-6", { status: "in_review", labels: ["approve"], comments: [inReviewSys()] })], taskRuns: new Map([["t-PLG-5", [j]], ["t-PLG-6", [k]]]) }));
    expect(launches(two)).toHaveLength(1);
  });

  it("an urgent director and an acceptance in one pass: the urgent one goes, the acceptance waits", () => {
    const j = judged();
    const urgentDown = task("PLG-7", { status: "in_progress", labels: ["urgent"], comments: [comment({ body: "Срочно: 502", createdAt: iso(3 * MIN) }), comment({ body: "К директору: срочно — откат DNS", createdAt: iso(2 * MIN) })] });
    const actions = decide(snap({ cfg: withDirector(), tasks: [inReview([], { labels: ["approve"] }), urgentDown], taskRuns: new Map([["t-PLG-5", [j]], ["t-PLG-7", [ended(run({ role: "product", taskId: "t-PLG-7", reason: urgentRunReason("product", "PLG", "t-PLG-7"), presetName: "Product" }))]]]) }));
    expect(of(actions, "launchUrgent").map((a) => a.stage)).toEqual(["director"]);
    expect(launches(actions)).toHaveLength(0);
  });

  it("pause, no places, no director → no launch, a line in the feed", () => {
    const j = judged();
    const taskRuns = new Map([["t-PLG-5", [j]]]);
    const tasks = [inReview([], { labels: ["approve"] })];
    const paused = decide(snap({ cfg: withDirector(), tasks, taskRuns, state: { ...snap().state, paused: true } }));
    expect(launches(paused)).toHaveLength(0);
    expect(of(paused, "journal").find((x) => x.taskId === "t-PLG-5")?.text).toContain("директор пока не запущен — эстафета на паузе");
    const full = decide(snap({ cfg: withDirector(), tasks, taskRuns, boardWorkingElsewhere: 4 }));
    expect(launches(full)).toHaveLength(0);
    expect(of(full, "journal").find((x) => x.taskId === "t-PLG-5")?.text).toContain("заняты все 4 мест");
    const none = decide(snap({ cfg: config(), tasks, taskRuns }));
    expect(launches(none)).toHaveLength(0);
    expect(of(none, "journal").find((x) => x.taskId === "t-PLG-5")?.text).toContain("директора в эстафете нет");
  });
});

describe("acceptance: epics", () => {
  const PLAN = "## План\n1. PLG-7 API\n2. PLG-8 экран\nЗона владельца: нет\n## Журнал решений";
  const epicInReview = (comments: CommentView[] = [], labels = ["epic"]) =>
    task("PLG-9", { status: "in_review", labels, description: PLAN, comments: [sys("Status changed to In Review by agent (lead)", iso(30 * MIN)), ...comments] });

  it("a plan In Review → approve, the notice and the director at once; the next pass — no second one", () => {
    const actions = decide(snap({ cfg: withDirector(), tasks: [epicInReview()] }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ taskId: "t-PLG-9", addLabels: ["approve"] });
    const [launch] = launches(actions);
    expect(launch).toMatchObject({ taskId: "t-PLG-9", presetName: "Director", what: expect.stringContaining("план эпика на утверждении") });
    expect(launch!.caseKey).toMatch(/^plan:/);
    const d = run({ role: "director", taskId: "t-PLG-9", reason: approveRunReason("PLG", "t-PLG-9", launch!.caseKey), presetName: "Director", startedAt: iso(MIN) });
    expect(launches(decide(snap({ cfg: withDirector(), tasks: [epicInReview([], ["epic", "approve"])], openRuns: [d], live: new Map([[d.agentId!, agent(d.agentId!)]]) })))).toHaveLength(0);
    expect(launches(decide(snap({ cfg: withDirector(), tasks: [epicInReview([], ["epic", "approve"])], taskRuns: new Map([["t-PLG-9", [ended(d)]]]) })))).toHaveLength(0);
    // «Директор: да» approves; nobody started.
    expect(launches(decide(snap({ cfg: withDirector(), tasks: [epicInReview([director("Директор: да")], ["epic", "approve"])] })))).toHaveLength(0);
  });

  it("«Вопрос: директору — приёмка эпика» + question in the epic → the notice and the director at once; another question of the lead — the notice only", () => {
    const asked = comment({ body: "Вопрос: директору — приёмка эпика: все подзадачи закрыты, экраны во вложениях", createdAt: iso(2 * MIN), threadId: "lead", authorName: "agent (lead)" });
    const epic = task("PLG-9", { status: "in_progress", labels: ["epic", "question"], comments: [asked] });
    const actions = decide(snap({ cfg: withDirector(), tasks: [epic] }));
    expect(of(actions, "notify").map((n) => n.message).join("\n")).toContain("вопрос ведущего эпика — решает директор");
    expect(launches(actions)).toEqual([expect.objectContaining({ taskId: "t-PLG-9", caseKey: `epic:${asked.id}`, detail: expect.stringContaining("экраны во вложениях") })]);
    const d = run({ role: "director", taskId: "t-PLG-9", reason: approveRunReason("PLG", "t-PLG-9", `epic:${asked.id}`), presetName: "Director", startedAt: iso(MIN) });
    expect(launches(decide(snap({ cfg: withDirector(), tasks: [epic], taskRuns: new Map([["t-PLG-9", [ended(d)]]]) })))).toHaveLength(0);
    const other = task("PLG-9", { status: "in_progress", labels: ["epic", "question"], comments: [comment({ body: "Вопрос: директору — порядок подзадач", createdAt: iso(2 * MIN) })] });
    const plain = decide(snap({ cfg: withDirector(), tasks: [other] }));
    expect(of(plain, "notify")).toHaveLength(1);
    expect(launches(plain)).toHaveLength(0);
  });
});
