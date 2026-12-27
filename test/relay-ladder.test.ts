// Fork tests (FORK.md): lists of questions in the relay (PLG-49, owner 2026-12-27) — questions and
// acceptance go to the director, not the owner; notification routes by channel.
import { describe, expect, it } from "vitest";
import { notifyRoute, parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import { productRunOf, productRunReason, questionRemoved, questionSince } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { flushOutbox, initOutbox, putNotice } from "../server/relay/outbox";
import { ladderAnswer, planOwnerZone } from "../server/relay/prompts";
import type { RelayRun } from "../server/relay/state";
import { openTasksDatabase } from "../server/sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

describe("ladder: reading the answers", () => {
  it("«Директор: …», «Директор 27.12: …», «Ответ продакта: …» are answers; passing up is not", () => {
    const roles = ["директор", "продакт"];
    expect(ladderAnswer("Директор: делаем вариант A", roles)).toEqual({ role: "директор", text: "делаем вариант A" });
    expect(ladderAnswer("**Директор 27.12:** да", roles)).toEqual({ role: "директор", text: "да" });
    expect(ladderAnswer("Ответ директора: вариант Б", roles)?.role).toBe("директор");
    expect(ladderAnswer("Решение продакта: порядок PLG-7, потом PLG-8", roles)?.role).toBe("продакт");
    expect(ladderAnswer("Директор: к владельцу — это деньги", roles)).toBeNull();
    expect(ladderAnswer("Продакт: к директору: между направлениями", roles)).toBeNull();
    expect(ladderAnswer("Директор, проход 27.12 03:54. Пауза шире", roles)).toBeNull();
    expect(ladderAnswer("Проход директора 27.12: всё стоит", roles)).toBeNull();
    expect(ladderAnswer("Продакт: да", ["директор"])).toBeNull();
  });

  it("plan items of the owner's zone are the lines that mention it, except «Зона владельца: нет»", () => {
    expect(planOwnerZone("## План\n1. PLG-7 API\n2. Публикация в Play (зона владельца: публичное)")).toEqual(["2. Публикация в Play (зона владельца: публичное)"]);
    expect(planOwnerZone("## План\n1. PLG-7\nЗона владельца: нет")).toEqual([]);
    expect(planOwnerZone("")).toEqual([]);
  });

  it("the question's time and its label taken off", () => {
    const t = task("PLG-5", {
      status: "on_hold",
      comments: [
        sys("Labels changed to task, question by agent (x)", iso(50 * MIN)),
        sys("Status changed to On Hold by agent (x)", iso(49 * MIN)),
        sys("Labels changed to task by agent (dir)", iso(5 * MIN)),
      ],
      labels: ["task"],
    });
    expect(questionSince({ ...t, labels: ["task", "question"] }, "question")).toBe(iso(49 * MIN));
    expect(questionRemoved(t, "question")).toEqual({ author: "agent (dir)", at: iso(5 * MIN) });
    expect(questionRemoved({ ...t, comments: [...t.comments.slice(0, 2), sys("Labels changed to task by Эстафета", iso(5 * MIN))] }, "question")).toBeNull();
    // Created straight in On Hold with question (no status or label line): its question asked, the label cleared later → answered.
    const created = task("PLG-8", { status: "on_hold", labels: [], createdAt: iso(50 * MIN), comments: [comment({ body: "Вопрос: A или Б?", createdAt: iso(49 * MIN) }), sys("Labels cleared by agent (product)", iso(5 * MIN))] });
    expect(questionRemoved(created, "question")).toEqual({ author: "agent (product)", at: iso(5 * MIN) });
    expect(questionRemoved({ ...created, comments: created.comments.slice(1) }, "question", true)).toEqual({ author: "agent (product)", at: iso(5 * MIN) });
    // …without any sign of a question: a deliberate hold; by the relay itself: not an answer.
    expect(questionRemoved({ ...created, comments: created.comments.slice(1) }, "question")).toBeNull();
    expect(questionRemoved({ ...created, comments: [created.comments[0]!, sys("Labels cleared by Эстафета", iso(5 * MIN))] }, "question")).toBeNull();
    // On Hold and question taken off in one update (DST-34): a deliberate hold, not an answer.
    expect(questionRemoved({ ...t, comments: [sys("Labels changed to task, question by agent (x)", iso(50 * MIN)), sys("Status changed to On Hold by agent (d)", iso(5 * MIN)), sys("Labels changed to task by agent (d)", iso(5 * MIN))] }, "question")).toBeNull();
  });
});

describe("ladder: notification routes (relay.json notify)", () => {
  const base = { version: 2, homeTask: "PLG-1", presets: { executor: "Dev", handoff: "Handoff" } };
  const read = (extra: Record<string, unknown>) => {
    const parsed = parseRelayConfig(JSON.stringify({ ...base, ...extra }));
    if (parsed.status !== "ok") throw new Error(parsed.status === "invalid" ? parsed.error : "missing");
    return parsed.config;
  };

  it("decision and digest to the director's inbox unbatched, urgent to Telegram; no route → notifyCommand", () => {
    const cfg = read({
      notifyCommand: ["paseo-telegram", "send", "{taskKey}", "{message}"],
      notify: {
        decision: { command: ["relay-notice.sh", "{taskKey}", "{message}"], batch: false },
        digest: { command: ["relay-notice.sh", "{taskKey}", "{message}"], batch: false },
      },
    });
    expect(notifyRoute(cfg, "decision")).toEqual({ command: ["relay-notice.sh", "{taskKey}", "{message}"], batch: false });
    expect(notifyRoute(cfg, "digest")?.batch).toBe(false);
    expect(notifyRoute(cfg, "urgent")).toEqual({ command: ["paseo-telegram", "send", "{taskKey}", "{message}"], batch: true });
    const short = read({ notify: { urgent: ["paseo-telegram", "send", "--urgent", "{taskKey}", "{message}"] } });
    expect(notifyRoute(short, "urgent")).toEqual({ command: ["paseo-telegram", "send", "--urgent", "{taskKey}", "{message}"], batch: true });
    expect(notifyRoute(short, "decision")).toBeNull();
    expect(read({}).ladder).toEqual({ answer: ["директор", "продакт"], accept: ["директор"] });
  });

  it("an unbatched route sends every decision and every trouble line at once; urgent goes on its own channel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tasks-ladder-"));
    const db = openTasksDatabase(join(dir, "tasks.db"));
    try {
      initOutbox(db);
      const at = Date.parse("2026-12-27T10:00:00.000Z");
      const sent: [string, string, string][] = [];
      const flush = (now: number) => flushOutbox({
        db, chainId: "factory", now,
        send: async (key, text, channel) => (sent.push([channel, key, text]), "sent"),
        batched: (channel) => channel === "urgent",
        ownerAnsweredSince: () => false,
        event: () => {},
      });
      putNotice(db, { key: "a", chainId: "factory", taskKey: "PLG-5", channel: "decision", text: "приёмка: решает директор" }, at);
      putNotice(db, { key: "b", chainId: "factory", taskKey: "PLG-6", channel: "decision", text: "лимит возвратов" }, at);
      putNotice(db, { key: "c", chainId: "factory", taskKey: "PLG-7", channel: "digest", text: "две попытки упали" }, at);
      putNotice(db, { key: "d", chainId: "factory", taskKey: "PLG-8", channel: "urgent", text: "упало у пользователей" }, at);
      expect(await flush(at)).toBeNull();
      expect(sent).toEqual([
        ["decision", "PLG-5", "приёмка: решает директор"],
        ["decision", "PLG-6", "лимит возвратов"],
        ["digest", "PLG-7", "две попытки упали"],
        ["urgent", "PLG-8", "упало у пользователей"],
      ]);
      // A second decision on PLG-5 waits until someone up the ladder answers there.
      putNotice(db, { key: "e", chainId: "factory", taskKey: "PLG-5", channel: "decision", text: "ещё" }, at + 60_000);
      await flush(at + 60_000);
      expect(sent).toHaveLength(4);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ladder: questions and acceptance go to the director", () => {
  const held = (comments: CommentView[], labels = ["question"]) =>
    task("PLG-5", {
      status: "on_hold",
      labels,
      comments: [
        comment({ body: "Вопрос: вариант A или Б?", createdAt: iso(50 * MIN) }),
        sys("Status changed to On Hold by agent (x)", iso(49 * MIN)),
        sys("Labels changed to question by agent (x)", iso(49 * MIN)),
        ...comments,
      ],
    });

  const withProduct = () => config({ product: { preset: "Product" } });
  const productRun = (patch: Partial<RelayRun> = {}) => run({ role: "product", taskId: "t-PLG-5", reason: "product:PLG", presetName: "Product", startedAt: iso(10 * MIN), ...patch });

  it("a «Вопрос:» with question wakes the product of its project, not the director; one product per project", () => {
    const other = { ...held([]), id: "t-PLG-6", key: "PLG-6" };
    const actions = decide(snap({ cfg: withProduct(), tasks: [held([]), other] }));
    expect(of(actions, "launchProduct")).toEqual([expect.objectContaining({ prefix: "PLG", presetName: "Product", attempt: 1, taskIds: ["t-PLG-5", "t-PLG-6"] })]);
    expect(of(actions, "notify")).toHaveLength(0);
    expect(of(actions, "launchExecutor")).toHaveLength(0);
    // A product already at work on PLG: nobody new.
    const r = productRun();
    const busy = decide(snap({ cfg: withProduct(), tasks: [held([]), other], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) }));
    expect(of(busy, "launchProduct")).toHaveLength(0);
    expect(of(busy, "notify")).toHaveLength(0);
    // Paused or no launches left: no product either.
    expect(of(decide(snap({ cfg: withProduct(), tasks: [held([])], state: { ...snap().state, paused: true } })), "launchProduct")).toHaveLength(0);
  });

  it("the product takes no executor slot: it starts while executors fill the concurrency", () => {
    const e = run({ role: "executor", taskId: "t-PLG-7" });
    const working = task("PLG-7", { status: "in_progress" });
    const actions = decide(snap({ cfg: withProduct(), tasks: [held([]), working], openRuns: [e], live: new Map([[e.agentId!, agent(e.agentId!)]]) }));
    expect(of(actions, "launchProduct")).toHaveLength(1);
  });

  it("the product's turn ends → run closed and archived; no answer → the question goes to the director", () => {
    const r = productRun({ lastTurn: "completed", turns: 1 });
    const closing = decide(snap({ cfg: withProduct(), tasks: [held([])], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle")]]) }));
    expect(of(closing, "closeRun")[0]).toMatchObject({ runId: r.id, outcome: "reported" });
    expect(of(closing, "archiveAgent")[0]).toMatchObject({ archiveOwnWorkspace: false });
    expect(of(closing, "notify")).toHaveLength(0);
    const ended = { ...r, endedAt: iso(MIN), outcome: "reported" as const };
    const next = decide(snap({ cfg: withProduct(), tasks: [held([])], taskRuns: new Map([["t-PLG-5", [ended]]]) }));
    expect(of(next, "launchProduct")).toHaveLength(0);
    expect(of(next, "notify")).toEqual([expect.objectContaining({ channel: "decision", message: expect.stringContaining("продакт PLG не ответил на вопрос — решает директор: вариант A или Б?") })]);
  });

  it("«К директору: …» from the product → one notice to the director's inbox, no new product", () => {
    const up = director("К директору: это между направлениями, рекомендую A");
    const r = { ...productRun(), endedAt: iso(MIN), outcome: "reported" as const };
    const actions = decide(snap({ cfg: withProduct(), tasks: [held([up])], taskRuns: new Map([["t-PLG-5", [r]]]) }));
    expect(of(actions, "notify")).toEqual([expect.objectContaining({ channel: "decision", taskKey: "PLG-5", message: expect.stringContaining("вопрос к директору от продакта: это между направлениями"), onceKey: `notify:to-director:${up.id}` })]);
    expect(of(actions, "launchProduct")).toHaveLength(0);
    expect(of(actions, "setStatus")).toHaveLength(0);
    // The director answers → Todo.
    expect(of(decide(snap({ cfg: withProduct(), tasks: [held([up, director("Директор: A")])] })), "setStatus")[0]).toMatchObject({ status: "todo", removeLabels: ["question"] });
  });

  it("PLG-49 check 2: a product run counts only for the questions it was given", () => {
    const six = () => ({ ...held([]), id: "t-PLG-6", key: "PLG-6" });
    // PLG-6's executor is still ending its turn: the product gets PLG-5 only.
    const e = run({ role: "executor", taskId: "t-PLG-6" });
    const first = decide(snap({ cfg: withProduct(), tasks: [held([]), six()], openRuns: [e], live: new Map([[e.agentId!, agent(e.agentId!)]]) }));
    expect(of(first, "launchProduct")).toEqual([expect.objectContaining({ taskIds: ["t-PLG-5"] })]);
    // The product answered PLG-5 and ended; PLG-6's executor ended too → the product on PLG-6, not the director.
    const ended = productRun({ reason: productRunReason("PLG", ["t-PLG-5"]), endedAt: iso(MIN), outcome: "reported" });
    const answered = held([director("Продакт: вариант A")]);
    const next = decide(snap({ cfg: withProduct(), tasks: [answered, six()], taskRuns: new Map([["t-PLG-5", [ended]]]) }));
    expect(of(next, "launchProduct")).toEqual([expect.objectContaining({ taskIds: ["t-PLG-6"], attempt: 1 })]);
    expect(notices(next)).not.toContain("PLG-6");
    expect(of(next, "notify")).toHaveLength(0);
    // Runs from before the list (reason "product:PLG") count for their own task only.
    const old = { ...ended, reason: "product:PLG" };
    expect(of(decide(snap({ cfg: withProduct(), tasks: [answered, six()], taskRuns: new Map([["t-PLG-5", [old]]]) })), "launchProduct")).toEqual([expect.objectContaining({ taskIds: ["t-PLG-6"] })]);
    // Two failed runs on another question are not two attempts at PLG-6.
    const failed = [1, 2].map((n) => productRun({ reason: productRunReason("PLG", ["t-PLG-5"]), startedAt: iso((10 + n) * MIN), endedAt: iso(MIN), outcome: "failed" }));
    const afterFails = decide(snap({ cfg: withProduct(), tasks: [answered, six()], taskRuns: new Map([["t-PLG-5", failed]]) }));
    expect(of(afterFails, "launchProduct")).toEqual([expect.objectContaining({ taskIds: ["t-PLG-6"], attempt: 1 })]);
    expect(of(afterFails, "notify")).toHaveLength(0);
    // A question really given to the product and left unanswered still goes up.
    const given = productRun({ taskId: "t-PLG-5", reason: productRunReason("PLG", ["t-PLG-5", "t-PLG-6"]), endedAt: iso(MIN), outcome: "reported" });
    const up = decide(snap({ cfg: withProduct(), tasks: [answered, six()], taskRuns: new Map([["t-PLG-5", [given]]]) }));
    expect(of(up, "launchProduct")).toHaveLength(0);
    expect(of(up, "notify")).toEqual([expect.objectContaining({ taskKey: "PLG-6", message: expect.stringContaining("продакт PLG не ответил на вопрос — решает директор") })]);
    const twice = [1, 2].map((n) => productRun({ reason: productRunReason("PLG", ["t-PLG-6"]), startedAt: iso((10 + n) * MIN), endedAt: iso(MIN), outcome: "failed" }));
    expect(of(decide(snap({ cfg: withProduct(), tasks: [answered, six()], taskRuns: new Map([["t-PLG-6", twice]]) })), "notify")[0]!.message).toContain("продакт PLG дважды не справился");
  });

  it("product run reasons carry their question tasks", () => {
    expect(productRunReason("PLG", ["a", "b"])).toBe("product:PLG:a,b");
    expect(productRunOf({ reason: "product:PLG:a,b", taskId: "a" })).toEqual({ prefix: "PLG", taskIds: ["a", "b"] });
    expect(productRunOf({ reason: "product:plg", taskId: "x" })).toEqual({ prefix: "PLG", taskIds: ["x"] });
    expect(productRunOf({ reason: "queue", taskId: "x" })).toBeNull();
  });

  it("no product preset, or the epic lead's question → the director at once", () => {
    expect(of(decide(snap({ tasks: [held([])] })), "notify")).toEqual([expect.objectContaining({ message: expect.stringContaining("продакта нет, решает директор") })]);
    const epicQ = { ...held([]), status: "in_progress" as const, labels: ["epic", "question"] };
    const actions = decide(snap({ cfg: withProduct(), tasks: [epicQ] }));
    expect(of(actions, "launchProduct")).toHaveLength(0);
    expect(of(actions, "notify")[0]!.message).toContain("вопрос ведущего эпика — решает директор");
  });

  it("answered or in Backlog → no product", () => {
    expect(of(decide(snap({ cfg: withProduct(), tasks: [held([director("Продакт: A")])] })), "launchProduct")).toHaveLength(0);
    expect(of(decide(snap({ cfg: withProduct(), tasks: [held([owner("Б")])] })), "launchProduct")).toHaveLength(0);
    expect(of(decide(snap({ cfg: withProduct(), tasks: [{ ...held([]), status: "backlog" }] })), "launchProduct")).toHaveLength(0);
  });

  it("the director's answer in a question task → Todo without question, one event", () => {
    const actions = decide(snap({ tasks: [held([director("Директор: вариант A, обратимо")])] }));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: "t-PLG-5", status: "todo", removeLabels: ["question"] })]);
    expect(of(actions, "journal").find((j) => j.event === "status")?.text).toContain("ответ (директор)");
    expect(of(actions, "launchHandoff")).toHaveLength(0);
  });

  it("the product's answer counts too; passing up, an old answer or a run at work do not", () => {
    expect(of(decide(snap({ tasks: [held([director("Решение продакта: сначала PLG-7")])] })), "setStatus")[0]).toMatchObject({ status: "todo" });
    expect(of(decide(snap({ tasks: [held([director("Продакт: к директору: это между направлениями")])] })), "setStatus")).toHaveLength(0);
    expect(of(decide(snap({ tasks: [held([director("Директор: да", iso(55 * MIN))])] })), "setStatus")).toHaveLength(0);
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    expect(of(decide(snap({ tasks: [held([director("Директор: да")])], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) })), "setStatus").filter((a) => a.taskId === "t-PLG-5" && a.status === "todo")).toHaveLength(0);
  });

  it("question taken off an On Hold task (not by the relay) → Todo", () => {
    const t = held([sys("Labels changed to code by agent (dir)", iso(2 * MIN))], ["code"]);
    const actions = decide(snap({ tasks: [t] }));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: "t-PLG-5", status: "todo" })]);
    // On Hold that never had question (waiting for people) stays.
    const waiting = task("PLG-6", { status: "on_hold", comments: [sys("Status changed to On Hold by agent (x)", iso(9 * MIN))] });
    expect(of(decide(snap({ tasks: [waiting] })), "setStatus")).toHaveLength(0);
  });

  it("the owner's answer still goes through the handoff (§10.3)", () => {
    const actions = decide(snap({ tasks: [held([owner("Вариант Б")])] }));
    expect(of(actions, "setStatus").filter((a) => a.taskId === "t-PLG-5")).toHaveLength(0);
    expect(of(actions, "launchHandoff")[0]?.ownerReplies).toHaveLength(1);
  });

  const reviewerRun = (patch: Partial<RelayRun> = {}) => run({ role: "reviewer", taskId: "t-PLG-5", ...patch });
  const inReview = (comments: CommentView[] = [], patch: Partial<TaskView> = {}) =>
    task("PLG-5", { status: "in_review", comments: [sys("Status changed to In Review by agent (a-x)", iso(30 * MIN)), ...comments], ...patch });

  it("«приёмка владельца» → the notice says the director decides; «Директор: да» → Done, remarks → rework", () => {
    const r = reviewerRun();
    const actions = decide(snap({ tasks: [inReview([comment({ threadId: r.agentId, body: "Вердикт: приёмка владельца — видят пользователи" })])], openRuns: [r] }));
    expect(notices(actions)).toContain("приёмка: решает директор");
    expect(notices(actions)).not.toMatch(/ваш|Ответьте/);

    const done = { ...r, endedAt: iso(10 * MIN), outcome: "owner" as const, startedAt: iso(20 * MIN) };
    const runs = new Map([["t-PLG-5", [done]]]);
    const yes = decide(snap({ tasks: [inReview([director("Директор: да, принимаю")], { labels: ["approve"] })], taskRuns: runs }));
    expect(of(yes, "setStatus")[0]).toMatchObject({ status: "done", removeLabels: ["approve", "rework"] });
    expect(of(yes, "journal").some((j) => j.text.includes("директор принял"))).toBe(true);
    const remarks = decide(snap({ tasks: [inReview([director("Директор: кнопка не та")], { labels: ["approve"] })], taskRuns: runs }));
    expect(of(remarks, "setStatus")[0]).toMatchObject({ status: "todo", addLabels: ["rework"] });
    // The product does not accept results.
    const product = decide(snap({ tasks: [inReview([director("Продакт: да")], { labels: ["approve"] })], taskRuns: runs }));
    expect(of(product, "setStatus")).toHaveLength(0);
  });

  it("after 2 returns the task goes to the director, not the owner", () => {
    const returned = [1, 2].map((n) => run({ role: "reviewer", taskId: "t-PLG-5", endedAt: iso((50 - n) * MIN), outcome: "returned", reportCommentId: `c-ret-${n}` }));
    const r = reviewerRun();
    const actions = decide(snap({ tasks: [inReview([comment({ threadId: r.agentId, body: "Вердикт: вернуть" })])], openRuns: [r], taskRuns: new Map([["t-PLG-5", returned]]) }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ status: "on_hold", addLabels: ["question"] });
    expect(of(actions, "comment")[0]!.body).toContain("решение за директором");
    expect(of(actions, "comment")[0]!.body).not.toContain("владельц");
    expect(notices(actions)).toContain("решает директор");
    // The director's answer then returns it to Todo like any question.
    const next = task("PLG-5", {
      status: "on_hold",
      labels: ["question"],
      comments: [sys("Status changed to On Hold by Эстафета", iso(9 * MIN)), sys("Labels changed to question by Эстафета", iso(9 * MIN)), director("Директор: принять как есть нельзя, вернуть — покрыть пустой ввод")],
    });
    expect(of(decide(snap({ tasks: [next] })), "setStatus")[0]).toMatchObject({ status: "todo", removeLabels: ["question"] });
  });
});

describe("ladder: epic plan — the director's «да» approves without the owner's zone", () => {
  const PLAN = "## План\n1. PLG-7 API\n2. PLG-8 экран\nЗона владельца: нет\n## Журнал решений";
  const ZONE = "## План\n1. PLG-7 API\n2. Выкладка в Play (зона владельца: публичное)\n## Журнал решений";
  const epic = (description: string, comments: CommentView[] = [], labels = ["epic", "approve"]) =>
    task("PLG-9", { status: "in_review", labels, description, comments: [sys("Status changed to In Review by agent (lead)", iso(30 * MIN)), ...comments] });

  it("a plan In Review → approve and one notice to the director", () => {
    const actions = decide(snap({ tasks: [epic(PLAN, [], ["epic"])] }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ taskId: "t-PLG-9", addLabels: ["approve"] });
    expect(notices(actions)).toContain("план эпика ждёт одобрения — решает директор");
    expect(of(actions, "launchReviewer")).toHaveLength(0);
    expect(of(actions, "launchExecutor")).toHaveLength(0);
  });

  it("«Директор: да» without the owner's zone → approved, In Progress for the lead", () => {
    const actions = decide(snap({ tasks: [epic(PLAN, [director("Директор: да")])] }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ status: "in_progress", removeLabels: ["approve"] });
    expect(of(actions, "comment")[0]!.body).toContain("план одобрен (директор)");
  });

  it("«Директор: да» over the owner's zone → not approved, the owner decides; his «да» approves", () => {
    const d = director("Директор: да", iso(5 * MIN));
    const actions = decide(snap({ tasks: [epic(ZONE, [d])] }));
    expect(of(actions, "setStatus").filter((a) => a.taskId === "t-PLG-9")).toHaveLength(0);
    expect(of(actions, "comment")[0]!.body).toContain("Выкладка в Play");
    expect(notices(actions)).toContain("нужен «да» владельца");
    const after = decide(snap({ tasks: [epic(ZONE, [d, owner("да", iso(MIN))])] }));
    expect(of(after, "setStatus")[0]).toMatchObject({ status: "in_progress", removeLabels: ["approve"] });
    expect(of(after, "comment")[0]!.body).toContain("план одобрен (владелец)");
  });

  it("remarks go back to the lead; approve taken off by the owner approves", () => {
    const remarks = decide(snap({ tasks: [epic(PLAN, [director("Директор: порядок наоборот")])] }));
    expect(of(remarks, "setStatus")[0]).toMatchObject({ status: "in_progress", removeLabels: ["approve"] });
    expect(of(remarks, "comment")[0]!.body).toContain("правки к плану (директор");
    const removed = epic(ZONE, [sys("Labels changed to epic, approve by Эстафета", iso(29 * MIN)), sys("Labels changed to epic by You", iso(MIN))], ["epic"]);
    expect(of(decide(snap({ tasks: [removed] })), "setStatus")[0]).toMatchObject({ status: "in_progress" });
  });
});
