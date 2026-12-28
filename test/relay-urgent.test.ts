// Fork tests (FORK.md): urgent from below (PLG-57, owner 27.12) — the same ladder as a question, only at
// once: «Срочно:» + urgent wakes the product of the task's project, its «К директору: срочно» wakes the
// director; the relay never writes to the owner.
import { describe, expect, it } from "vitest";
import { choosePreset } from "../server/relay/choose";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import { urgentRunOf, urgentRunReason } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { urgentDirectorInstructions, urgentProductInstructions, urgentToDirector } from "../server/relay/prompts";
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

// The pass summary (for `relay status`) closes every decision; tests read the rest.
const kinds = (actions: Action[]) => actions.filter((a) => a.kind !== "summary").map((a) => a.kind);
const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);


const sys = (body: string, createdAt: string) => comment({ kind: "system", authorName: "Tasks", body, createdAt });
const director = (body: string, createdAt = iso(MIN)) => comment({ kind: "agent", authorName: "agent (dir)", threadId: "dir", body, createdAt });
const owner = (body: string, createdAt = iso(MIN)) => comment({ kind: "user", authorName: "You", body, createdAt });
const notices = (actions: Action[]) => of(actions, "notify").map((n) => n.message).join("\n");


const withBoth = (top: Record<string, unknown> = {}) => config({ product: { preset: "Product", fallbackPreset: "Product B" }, director: { preset: "Director", directory: "/hq" } }, top);
const raised = (body = "Срочно: сайт отдаёт 502 с 10:05", createdAt = iso(3 * MIN)) => comment({ body, createdAt, threadId: "exec", authorName: "agent (exec)" });
const urgentTask = (comments: CommentView[] = [raised()], patch: Partial<TaskView> = {}) =>
  task("PLG-5", { status: "in_progress", labels: ["urgent"], comments, ...patch });
const urgentRun = (stage: "product" | "director", patch: Partial<RelayRun> = {}) =>
  run({ role: stage, taskId: "t-PLG-5", reason: urgentRunReason(stage, "PLG", "t-PLG-5"), presetName: stage === "director" ? "Director" : "Product", startedAt: iso(2 * MIN), ...patch });
const ended = (r: RelayRun, outcome: "reported" | "failed" = "reported"): RelayRun => ({ ...r, endedAt: iso(MIN), outcome });
const passUp = (text = "К директору: срочно — нужен откат DNS, это деньги", createdAt = iso(MIN)) => comment({ body: text, createdAt, threadId: "prod", authorName: "agent (prod)" });

describe("urgent: reading", () => {
  it("«К директору: срочно …» is the urgent pass-up; a plain «К директору:» or «срочность» is not", () => {
    expect(urgentToDirector("К директору: срочно — нужен откат DNS")).toBe("нужен откат DNS");
    expect(urgentToDirector("**Продакт:** К директору: срочно, деньги")).toBe("деньги");
    expect(urgentToDirector("к директору: Срочно")).toBe("");
    expect(urgentToDirector("К директору: срочность низкая, решим утром")).toBeNull();
    expect(urgentToDirector("К директору: это между направлениями")).toBeNull();
    expect(urgentToDirector("Срочно: упало")).toBeNull();
  });

  it("urgent run reasons carry the stage, the project and the task", () => {
    expect(urgentRunReason("director", "plg", "t1")).toBe("urgent:director:PLG:t1");
    expect(urgentRunOf({ reason: "urgent:product:PLG:t1" })).toEqual({ stage: "product", prefix: "PLG", taskId: "t1" });
    expect(urgentRunOf({ reason: "product:PLG:t1" })).toBeNull();
    expect(urgentRunOf({ reason: null })).toBeNull();
  });

  it("the prompts: the product — «срочное снизу KEY», the director — «срочное KEY»; only the director writes to the owner", () => {
    const input = { chain: "factory", skill: "ahq-product", prefix: "PLG", key: "PLG-5", title: "Site", status: "In Progress", raised: "Срочно: 502", passedUp: "нужен откат DNS" };
    const product = urgentProductInstructions(input);
    expect(product).toContain("Ты — продакт PLG, срочное снизу PLG-5");
    expect(product).toContain("«К директору: срочно»");
    expect(product).toContain("Владельцу не пиши");
    expect(product).not.toContain("paseo-telegram");
    const director = urgentDirectorInstructions({ ...input, why: "продакт передал" });
    expect(director).toContain("Ты — директор компании Auterva, срочное PLG-5");
    expect(director).toContain("Продакт: нужен откат DNS");
    expect(director).toContain("paseo-telegram send --urgent PLG-5");
  });

  it("board relay.json: presets.director and directorDirectory make the chain's director; notify.urgent is dropped", () => {
    const parsed = parseRelayConfig(JSON.stringify({
      version: 2, homeTask: "PLG-1",
      presets: { executor: "Dev", handoff: "Handoff", product: "Product", director: "Director", directorFallback: "Director B" },
      directorDirectory: "/mnt/d/Source/auterva-hq",
      notify: { urgent: ["paseo-telegram", "send", "--urgent", "{taskKey}", "{message}"] },
    }));
    if (parsed.status !== "ok") throw new Error(parsed.status);
    expect(parsed.config.chains[0]!.director).toEqual({ preset: "Director", fallbackPreset: "Director B", directory: "/mnt/d/Source/auterva-hq" });
    expect(parsed.config.notify).toEqual({});
    const none = parseRelayConfig(JSON.stringify({ version: 2, homeTask: "PLG-1", presets: { executor: "Dev", handoff: "Handoff" } }));
    expect(none.status === "ok" && none.config.chains[0]!.director).toBeNull();
  });
});

describe("urgent: the product, then the director, at once", () => {
  it("«Срочно:» + urgent → the product of the project at once; no notice, nothing to the owner", () => {
    const actions = decide(snap({ cfg: withBoth(), tasks: [urgentTask()] }));
    expect(of(actions, "launchUrgent")).toEqual([expect.objectContaining({ stage: "product", taskId: "t-PLG-5", prefix: "PLG", presetName: "Product", attempt: 1 })]);
    expect(of(actions, "notify")).toHaveLength(0);
    // urgent without «Срочно:» — only the queue's priority; «Срочно:» without urgent — nothing.
    expect(of(decide(snap({ cfg: withBoth(), tasks: [urgentTask([])] })), "launchUrgent")).toHaveLength(0);
    expect(of(decide(snap({ cfg: withBoth(), tasks: [urgentTask([raised()], { labels: [] })] })), "launchUrgent")).toHaveLength(0);
    // Done or canceled: nothing.
    expect(of(decide(snap({ cfg: withBoth(), tasks: [urgentTask([raised()], { status: "done" })] })), "launchUrgent")).toHaveLength(0);
  });

  it("does not wait for a slot: over the executors' limits up to maxAgents + urgentExtra, past a busy product of the project", () => {
    const e1 = run({ role: "executor", taskId: "t-PLG-6" });
    const e2 = run({ role: "executor", taskId: "t-PLG-7" });
    const q = run({ role: "product", taskId: "t-PLG-8", reason: "product:PLG:t-PLG-8", presetName: "Product" });
    const live = new Map([e1, e2, q].map((r) => [r.agentId!, agent(r.agentId!)]));
    const busy = [urgentTask(), task("PLG-6", { status: "in_progress" }), task("PLG-7", { status: "in_progress" }), task("PLG-8", { status: "on_hold", labels: ["question"] })];
    // maxAgents 3: three at work, urgentExtra 1 → the urgent product starts.
    const actions = decide(snap({ cfg: withBoth(), tasks: busy, openRuns: [e1, e2, q], live }));
    expect(of(actions, "launchUrgent")).toHaveLength(1);
    // Four at work: no more room even for urgent — waits, an error after 5 minutes.
    const full = decide(snap({ cfg: withBoth(), tasks: busy, openRuns: [e1, e2, q], live, boardWorkingElsewhere: 1 }));
    expect(of(full, "launchUrgent")).toHaveLength(0);
    expect(of(full, "journal").filter((j) => j.event === "error")).toHaveLength(0);
    const late = decide(snap({ cfg: withBoth(), tasks: [urgentTask([raised(undefined, iso(6 * MIN))]), ...busy.slice(1)], openRuns: [e1, e2, q], live, boardWorkingElsewhere: 1 }));
    expect(of(late, "journal").find((j) => j.event === "error")?.text).toMatch(/срочное не может разбудить продакта PLG \(заняты все 4 мест\)\. Дежурный инженер: запусти проход директора вне расписания/);
    expect(of(late, "notify")).toEqual([expect.objectContaining({ channel: "decision", taskKey: "PLG-5" })]);
  });

  it("pause stops urgent launches too; stuck longer than 5 minutes → an error for the duty engineer", () => {
    const paused = { ...snap().state, paused: true };
    const fresh = decide(snap({ cfg: withBoth(), tasks: [urgentTask()], state: paused }));
    expect(of(fresh, "launchUrgent")).toHaveLength(0);
    expect(of(fresh, "journal").filter((j) => j.event === "error")).toHaveLength(0);
    const old = decide(snap({ cfg: withBoth(), tasks: [urgentTask([raised(undefined, iso(10 * MIN))])], state: paused }));
    expect(of(old, "journal").find((j) => j.event === "error")?.text).toContain("эстафета на паузе");
  });

  it("the product at work → nobody new; its turn ends → closed and archived", () => {
    const r = urgentRun("product");
    const busy = decide(snap({ cfg: withBoth(), tasks: [urgentTask()], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) }));
    expect(of(busy, "launchUrgent")).toHaveLength(0);
    const done = { ...r, lastTurn: "completed" as const, turns: 1 };
    const closing = decide(snap({ cfg: withBoth(), tasks: [urgentTask()], openRuns: [done], live: new Map([[r.agentId!, agent(r.agentId!, "idle")]]) }));
    expect(of(closing, "closeRun")[0]).toMatchObject({ runId: r.id, outcome: "reported" });
    expect(of(closing, "archiveAgent")[0]).toMatchObject({ agentId: r.agentId, archiveOwnWorkspace: false });
    expect(of(closing, "launchUrgent")).toHaveLength(0);
  });

  it("the product solved it («Продакт: …» or urgent off) → nothing more", () => {
    const r = ended(urgentRun("product"));
    const taskRuns = new Map([["t-PLG-5", [r]]]);
    const answered = urgentTask([raised(), comment({ body: "Продакт: откатил выкладку, работает", createdAt: iso(MIN) })]);
    expect(of(decide(snap({ cfg: withBoth(), tasks: [answered], taskRuns })), "launchUrgent")).toHaveLength(0);
    expect(of(decide(snap({ cfg: withBoth(), tasks: [urgentTask([raised()], { labels: [] })], taskRuns })), "launchUrgent")).toHaveLength(0);
  });

  it("«К директору: срочно» → the director at once; a plain «К директору:» is not urgent", () => {
    const r = ended(urgentRun("product"));
    const taskRuns = new Map([["t-PLG-5", [r]]]);
    const actions = decide(snap({ cfg: withBoth(), tasks: [urgentTask([raised(), passUp()])], taskRuns }));
    expect(of(actions, "launchUrgent")).toEqual([expect.objectContaining({ stage: "director", taskId: "t-PLG-5", presetName: "Director", attempt: 1, why: expect.stringContaining("продакт передал «К директору: срочно»") })]);
    expect(of(actions, "notify")).toHaveLength(0);
    // Even while the product's session still ends its turn.
    const open = urgentRun("product");
    const early = decide(snap({ cfg: withBoth(), tasks: [urgentTask([raised(), passUp()])], openRuns: [open], live: new Map([[open.agentId!, agent(open.agentId!)]]) }));
    expect(of(early, "launchUrgent").map((a) => a.stage)).toEqual(["director"]);
  });

  it("the product ended without an answer, failed twice, or is not configured → the director", () => {
    const silent = decide(snap({ cfg: withBoth(), tasks: [urgentTask()], taskRuns: new Map([["t-PLG-5", [ended(urgentRun("product"))]]]) }));
    expect(of(silent, "launchUrgent")).toEqual([expect.objectContaining({ stage: "director", why: expect.stringContaining("продакт PLG закончил ход без ответа") })]);
    const once = decide(snap({ cfg: withBoth(), tasks: [urgentTask()], taskRuns: new Map([["t-PLG-5", [ended(urgentRun("product"), "failed")]]]) }));
    expect(of(once, "launchUrgent")).toEqual([expect.objectContaining({ stage: "product", attempt: 2, presetName: "Product B" })]);
    const twice = [1, 2].map((n) => ended(urgentRun("product", { startedAt: iso((3 - n) * MIN + 1000) }), "failed"));
    expect(of(decide(snap({ cfg: withBoth(), tasks: [urgentTask()], taskRuns: new Map([["t-PLG-5", twice]]) })), "launchUrgent").map((a) => a.stage)).toEqual(["director"]);
    const noProduct = decide(snap({ cfg: config({ director: { preset: "Director" } }), tasks: [urgentTask()] }));
    expect(of(noProduct, "launchUrgent")).toEqual([expect.objectContaining({ stage: "director", why: expect.stringContaining("продакта нет") })]);
  });

  it("the director at work or done → nobody new; it is not archived (the owner's answer comes back to it)", () => {
    const d = urgentRun("director", { startedAt: iso(30_000) });
    const tasks = [urgentTask([raised(), passUp()])];
    const live = new Map([[d.agentId!, agent(d.agentId!)]]);
    expect(of(decide(snap({ cfg: withBoth(), tasks, openRuns: [d], live })), "launchUrgent")).toHaveLength(0);
    const done = { ...d, lastTurn: "completed" as const, turns: 1 };
    const closing = decide(snap({ cfg: withBoth(), tasks, openRuns: [done], live: new Map([[d.agentId!, agent(d.agentId!, "idle")]]) }));
    expect(of(closing, "closeRun")[0]).toMatchObject({ runId: d.id, outcome: "reported" });
    expect(of(closing, "archiveAgent")).toHaveLength(0);
    expect(of(decide(snap({ cfg: withBoth(), tasks, taskRuns: new Map([["t-PLG-5", [ended(d)]]]) })), "launchUrgent")).toHaveLength(0);
    // The director answered in the task: nothing more either.
    const answered = [urgentTask([raised(), passUp(), comment({ body: "Директор: откатываем, деньги согласую", createdAt: iso(10_000) })])];
    expect(of(decide(snap({ cfg: withBoth(), tasks: answered })), "launchUrgent")).toHaveLength(0);
  });

  it("the director failed twice or is not configured → the fallback: an error for the duty engineer and the director's inbox", () => {
    const twice = [1, 2].map((n) => ended(urgentRun("director", { startedAt: iso(10 * MIN - n * 1000) }), "failed"));
    const tasks = [urgentTask([raised(undefined, iso(20 * MIN)), passUp(undefined, iso(15 * MIN))])];
    const actions = decide(snap({ cfg: withBoth(), tasks, taskRuns: new Map([["t-PLG-5", twice]]) }));
    expect(of(actions, "launchUrgent")).toHaveLength(0);
    expect(of(actions, "journal").find((j) => j.event === "error")?.text).toContain("срочное не может разбудить директора (директор дважды не справился)");
    expect(of(actions, "notify")).toEqual([expect.objectContaining({ channel: "decision", message: expect.stringContaining("эстафета не смогла разбудить директора") })]);
    const noDirector = decide(snap({ cfg: config({ product: { preset: "Product" } }), tasks }));
    expect(of(noDirector, "journal").find((j) => j.event === "error")?.text).toContain("нет заготовки директора");
  });

  it("an urgent task with a question goes the urgent way only: no second product for the question", () => {
    const both = urgentTask([comment({ body: "Вопрос: откатывать?", createdAt: iso(4 * MIN) }), raised()], { status: "on_hold", labels: ["urgent", "question"] });
    const actions = decide(snap({ cfg: withBoth(), tasks: [both] }));
    expect(of(actions, "launchUrgent")).toHaveLength(1);
    expect(of(actions, "launchProduct")).toHaveLength(0);
  });
});

// PLG-79, owner 28.12: the director has a fallback of another provider (Codex) for urgent only, when
// Claude is out; the scheduled passes and the owner's batch stay on Claude (they do not use the preset).
describe("urgent: the director's fallback of another provider", () => {
  const board = () => {
    const parsed = parseRelayConfig(JSON.stringify({
      version: 2, homeTask: "PLG-1",
      presets: { executor: "Dev", handoff: "Handoff", director: "Доска · Директор", directorFallback: "Доска · Директор (Codex)" },
      directorDirectory: "/mnt/d/Source/auterva-hq",
    }));
    if (parsed.status !== "ok") throw new Error(parsed.status);
    return parsed.config.chains[0]!;
  };
  const presets = [
    { id: "p-dir", name: "Доска · Директор", providerId: "claude", fallbackPresetIds: ["p-dir-codex", "p-dir-glm"], environmentKind: "project-default" },
    { id: "p-dir-codex", name: "Доска · Директор (Codex)", providerId: "codex", fallbackPresetIds: [], environmentKind: "project-default" },
    { id: "p-dir-glm", name: "Доска · Директор (GLM)", providerId: "zai", fallbackPresetIds: [], environmentKind: "project-default" },
  ] as Parameters<typeof choosePreset>[1]["presets"];
  const claudeOut = (state: "out" | "probe" = "out") =>
    new Map([["claude", { provider: "claude", refusedAt: NOW - 5 * MIN, runId: "r-x", state, until: NOW + 25 * MIN, why: "отказ" }]]);

  it("Claude is free → the director on Claude", () => {
    expect(choosePreset({ role: "director", attempt: 1 }, { chain: board(), presets })).toMatchObject({ presetName: "Доска · Директор", providerId: "claude" });
  });

  it("Claude refused with its limit → the first launch goes to the Codex director", () => {
    const choice = choosePreset({ role: "director", attempt: 1 }, { chain: board(), presets, limits: claudeOut() });
    expect(choice).toMatchObject({ presetName: "Доска · Директор (Codex)", providerId: "codex", why: expect.stringContaining("«Доска · Директор» пропущена") });
  });

  it("the director on Claude failed → the retry goes to the Codex director", () => {
    expect(choosePreset({ role: "director", attempt: 2, previous: "Доска · Директор" }, { chain: board(), presets })).toMatchObject({
      presetName: "Доска · Директор (Codex)",
      providerId: "codex",
      why: "повтор: запасная заготовка из relay.json",
    });
  });

  it("Claude's window is over → one probe on Claude, not the fallback", () => {
    expect(choosePreset({ role: "director", attempt: 1 }, { chain: board(), presets, limits: claudeOut("probe") })).toMatchObject({ presetName: "Доска · Директор", probe: "claude" });
  });
});
