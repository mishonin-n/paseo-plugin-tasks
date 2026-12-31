// Fork tests (FORK.md): lists of questions in the relay (PLG-49, owner 2026-12-27) — questions and
// acceptance go to the director, not the owner; notification routes by channel.
import { describe, expect, it } from "vitest";
import { notifyRoute, parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { buildQueue, decide } from "../server/relay/decide";
import { openQuestion, ownerZoneHold, productRunOf, productRunReason, QUESTION_LABEL_ONLY, questionRemoved, questionSince, questionText } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { flushOutbox, initOutbox, putNotice } from "../server/relay/outbox";
import { disputeDecision, isOwnerYes, ladderAnswer, ladderHandoff, ownerZoneHeldLine, planOwnerZone } from "../server/relay/prompts";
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

  it("passing up further on in the first sentence is no answer either (PLG-125, AUT-11 28.12)", () => {
    const roles = ["директор", "продакт"];
    const aut11 = "Директор: срочным сообщением владельца не бужу — в пачку владельцу 28.12, 19:00, первым пунктом и отдельной кнопкой: «Сделать вариант (б)?». Почему не сразу: до пачки два часа.";
    expect(ladderAnswer(aut11, roles)).toBeNull();
    expect(ladderHandoff(aut11, roles)).toBe("директор");
    expect(ladderAnswer("Директор: в пачку владельцу 28.12 — вариант Б", roles)).toBeNull();
    expect(ladderAnswer("Директор 28.12: решать не мне, несу владельцу в пачку", roles)).toBeNull();
    expect(ladderAnswer("Продакт: это между направлениями, передаю директору", roles)).toBeNull();
    // Answers: a plain one, a negated hand-over, a hand-over mentioned only after the first sentence.
    expect(ladderAnswer("Директор: да, делай вариант A", roles)).toEqual({ role: "директор", text: "да, делай вариант A" });
    expect(ladderHandoff("Директор: да, делай вариант A", roles)).toBeNull();
    expect(ladderAnswer("Директор: решаю сам, в пачку не несу — делай A", roles)?.role).toBe("директор");
    expect(ladderAnswer("Директор: решаю сам, не к владельцу — делай A", roles)?.role).toBe("директор");
    expect(ladderAnswer("Директор: делай A. Итог отчёта положу в пачку владельцу 29.12.", roles)?.role).toBe("директор");
    expect(ladderAnswer("Директор: владельцу не нести, делай A", roles)?.role).toBe("директор");
  });

  it("a comment that says the question still waits for the owner is no answer, anywhere in it (PLG-204, PLG-171 29.12)", () => {
    const roles = ["директор", "продакт"];
    const plg171 = "Директор: принял уточнение продакта — в пачке 29.12 вопрос идёт одной строкой «да / нет» (агент сам создаёт токен и туннель, вход уже есть), пункт в `inbox/owner-queue.md` записан. Метка question остаётся до ответа владельца.";
    expect(ladderAnswer(plg171, roles)).toBeNull();
    expect(ladderHandoff(plg171, roles)).toBe("директор");
    for (const body of [
      "Директор: принял уточнение. Метка question остаётся до ответа владельца.",
      "Директор: принял. Метка `question` остается.",
      "Директор: формулировку поправил.\n\nQuestion оставляю, статус не меняю.",
      "Директор: учёл. Question не снимаю.",
      "Директор: учёл. Решение за ним, ждёт ответа владельца.",
      "Директор: поправил строку. Жду «да» владельца.",
    ]) expect(ladderAnswer(body, roles), body).toBeNull();
    // Answers: the owner's wait denied, or not about the question.
    expect(ladderAnswer("Директор: да, делай — ответа владельца не жду, это обратимо.", roles)?.role).toBe("директор");
    expect(ladderAnswer("Директор: решаю сам, не ждём владельца — делай вариант (б).", roles)?.role).toBe("директор");
    expect(ladderAnswer("Директор: да, делай вариант (б), question снимаю.", roles)?.role).toBe("директор");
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

  it("decision and digest to the director's inbox unbatched; no urgent route (PLG-57); no route → notifyCommand", () => {
    const cfg = read({
      notifyCommand: ["paseo-telegram", "send", "{taskKey}", "{message}"],
      notify: {
        decision: { command: ["relay-notice.sh", "{taskKey}", "{message}"], batch: false },
        digest: { command: ["relay-notice.sh", "{taskKey}", "{message}"], batch: false },
      },
    });
    expect(notifyRoute(cfg, "decision")).toEqual({ command: ["relay-notice.sh", "{taskKey}", "{message}"], batch: false });
    expect(notifyRoute(cfg, "digest")?.batch).toBe(false);
    // An old Telegram route for urgent is read and dropped: the relay never writes to the owner (PLG-57).
    const old = read({ notify: { urgent: ["paseo-telegram", "send", "--urgent", "{taskKey}", "{message}"] } });
    expect(old.notify).toEqual({});
    expect(notifyRoute(old, "decision")).toBeNull();
    expect(read({}).ladder).toEqual({ answer: ["директор", "продакт"], accept: ["директор"] });
  });

  it("an unbatched route sends every decision and every trouble line at once; an old urgent row goes to the director's inbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tasks-ladder-"));
    const db = openTasksDatabase(join(dir, "tasks.db"));
    try {
      initOutbox(db);
      const at = Date.parse("2026-12-27T10:00:00.000Z");
      const sent: [string, string, string][] = [];
      const flush = (now: number) => flushOutbox({
        db, chainId: "factory", now,
        send: async (key, text, channel) => (sent.push([channel, key, text]), "sent"),
        batched: () => false,
        ownerAnsweredSince: () => false,
        event: () => {},
      });
      putNotice(db, { key: "a", chainId: "factory", taskKey: "PLG-5", channel: "decision", text: "приёмка: решает директор" }, at);
      putNotice(db, { key: "b", chainId: "factory", taskKey: "PLG-6", channel: "decision", text: "лимит возвратов" }, at);
      putNotice(db, { key: "c", chainId: "factory", taskKey: "PLG-7", channel: "digest", text: "две попытки упали" }, at);
      // A row from before PLG-57 (channel "urgent"): the decision route, not Telegram.
      putNotice(db, { key: "d", chainId: "factory", taskKey: "PLG-8", channel: "urgent" as never, text: "упало у пользователей" }, at);
      expect(await flush(at)).toBeNull();
      expect(sent).toEqual([
        ["decision", "PLG-5", "приёмка: решает директор"],
        ["decision", "PLG-6", "лимит возвратов"],
        ["digest", "PLG-7", "две попытки упали"],
        ["decision", "PLG-8", "упало у пользователей"],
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

  it("a reply in a watched Telegram chat on an On Hold task → Todo, one event; a question to the owner still waits (PLG-24)", () => {
    const listener = (createdAt: string) =>
      comment({ kind: "user", authorName: "cli", body: "**Слушатель Telegram: новый ответ в @undua** (аккаунт «Николай М», получено автоматически)\n\n> 29.12 09:10: да, публикуйте", createdAt });
    const onHold = sys("Status changed to On Hold by agent (x)", iso(9 * MIN));
    const waiting = task("PLG-6", { status: "on_hold", comments: [onHold, listener(iso(2 * MIN))] });
    const actions = decide(snap({ tasks: [waiting] }));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: "t-PLG-6", status: "todo" })]);
    const events = of(actions, "journal").filter((j) => j.event === "status");
    expect(events.map((j) => [j.text, j.onceKey])).toEqual([["PLG-6: ответ в Telegram-чате @undua — задача в Todo.", expect.stringMatching(/^chat-incoming:c-/)]]);
    expect(of(actions, "launchHandoff")).toHaveLength(0);
    // Written before the task went On Hold — already seen by its executor.
    const old = task("PLG-6", { status: "on_hold", comments: [listener(iso(12 * MIN)), onHold] });
    expect(of(decide(snap({ tasks: [old] })), "setStatus")).toHaveLength(0);
    // On Hold with a question or an owner action waits for the answer, not for the chat.
    for (const labels of [["question"], ["owner"]]) {
      const asked = task("PLG-6", { status: "on_hold", labels, comments: [onHold, listener(iso(2 * MIN))] });
      expect(of(decide(snap({ tasks: [asked] })), "setStatus").filter((a) => a.taskId === "t-PLG-6" && a.status === "todo")).toHaveLength(0);
    }
    // Someone of the relay at work on it: the comment is theirs.
    const r = run({ role: "executor", taskId: "t-PLG-6" });
    expect(of(decide(snap({ tasks: [waiting], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) })), "setStatus").filter((a) => a.taskId === "t-PLG-6" && a.status === "todo")).toHaveLength(0);
    // Out of the chain (another project): not touched.
    const other = task("PRO-6", { status: "on_hold", comments: [onHold, listener(iso(2 * MIN))] });
    expect(of(decide(snap({ tasks: [other] })), "setStatus")).toHaveLength(0);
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

describe("ladder: the director decides a dispute after maxReworks returns (PLG-194)", () => {
  // Three rounds: executor → reviewer «вернуть», the third return over maxReworks 2 held the task On Hold + question.
  const rounds = () =>
    [1, 2, 3].flatMap((n) => [
      run({ role: "executor", taskId: "t-PLG-5", workspaceId: "w-exec", startedAt: iso((60 - n * 10) * MIN), endedAt: iso((56 - n * 10) * MIN), outcome: "reported", reportCommentId: `c-rep-${n}` }),
      run({ role: "reviewer", taskId: "t-PLG-5", startedAt: iso((55 - n * 10) * MIN), endedAt: iso((51 - n * 10) * MIN), outcome: "returned", reportCommentId: `c-ret-${n}` }),
    ]);
  const disputed = (answer: CommentView, patch: Partial<TaskView> = {}) =>
    task("PLG-5", {
      status: "on_hold",
      labels: ["question", "task"],
      threads: [{ threadId: "a-exec", workspaceId: "w-exec" }] as TaskView["threads"],
      comments: [
        sys("Status changed to On Hold by Эстафета", iso(20 * MIN)),
        sys("Labels changed to question, task by Эстафета", iso(20 * MIN)),
        comment({ kind: "system", authorName: "Эстафета", body: "Эстафета: проверяющий вернул задачу 3-й раз, а возвратов не больше 2. Третий круг не запускаю — решение за директором", createdAt: iso(20 * MIN) }),
        answer,
      ],
      ...patch,
    });
  const decideOn = (t: TaskView, runs = rounds()) => decide(snap({ tasks: [t], taskRuns: new Map([["t-PLG-5", runs]]) }));
  const statusEvents = (actions: Action[]) => of(actions, "journal").filter((j) => j.event === "status").map((j) => j.text);

  it("«Директор: принять как есть — …» → Done, question and rework off, «спор решён: принято как есть (директор)» (PLG-104 29.12)", () => {
    const actions = decideOn(disputed(director("Директор: принять как есть — сделано то, ради чего задача; пятый пункт — отдельной задачей.")));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: "t-PLG-5", status: "done", removeLabels: ["question", "rework"] })]);
    expect(statusEvents(actions)).toEqual(["PLG-5: спор решён: принято как есть (директор) — задача в Done."]);
    expect(of(actions, "putResume")).toHaveLength(0);
    // No executor is launched on the accepted work in the same pass.
    expect(kinds(actions)).not.toContain("launchExecutor");
    // The other words of acceptance; dated and bold forms of the role.
    for (const body of ["Директор: принимаю как есть.", "**Директор 29.12:** принять как есть", "Директор: да, принять"]) {
      expect(of(decideOn(disputed(director(body))), "setStatus")[0], body).toMatchObject({ status: "done" });
    }
  });

  it("«Директор: вернуть — …» → Todo with rework, the director's comment is the remarks of the continuation", () => {
    const answer = director("Директор: вернуть — покрыть пустой ввод тестом");
    const actions = decideOn(disputed(answer));
    expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: "t-PLG-5", status: "todo", addLabels: ["rework"], removeLabels: ["question"] })]);
    expect(of(actions, "putResume")[0]?.resume).toMatchObject({ taskId: "t-PLG-5", reason: "dispute-rework", note: answer.id, reportCommentId: "c-rep-3", workspaceId: "w-exec" });
    expect(statusEvents(actions)).toEqual(["PLG-5: спор решён: вернуть на доработку (директор) — задача в Todo с rework."]);
    // «принять как есть нельзя, вернуть …» is a return, not an acceptance.
    expect(of(decideOn(disputed(director("Директор: принять как есть нельзя, вернуть — покрыть пустой ввод"))), "setStatus")[0]).toMatchObject({ status: "todo", addLabels: ["rework"] });
    // The product's return counts as well.
    expect(of(decideOn(disputed(director("Продакт: вернуть — сначала тест"))), "setStatus")[0]).toMatchObject({ status: "todo", addLabels: ["rework"] });
  });

  it("«Директор: отменить» → Canceled; the product cannot accept the result — the task keeps waiting", () => {
    expect(of(decideOn(disputed(director("Директор: отменить — уже не нужна"))), "setStatus")[0]).toMatchObject({ status: "canceled", removeLabels: ["question", "rework"] });
    const product = decideOn(disputed(director("Продакт: принять как есть")));
    expect(of(product, "setStatus")).toHaveLength(0);
    expect(of(product, "journal").some((j) => j.event === "note" && j.text.includes("решает директор"))).toBe(true);
  });

  it("an ordinary question answered «Директор: …» works as before: Todo, question off, no rework", () => {
    // A «Вопрос:» from the executor after the director's return: the last run is the executor's.
    const later = [...rounds(), run({ role: "executor", taskId: "t-PLG-5", startedAt: iso(25 * MIN), endedAt: iso(21 * MIN), outcome: "question" as RelayRun["outcome"] })];
    const question = task("PLG-5", {
      status: "on_hold",
      labels: ["question"],
      comments: [comment({ body: "Вопрос: продакту — вариант A или Б?", createdAt: iso(21 * MIN) }), sys("Status changed to On Hold by agent (x)", iso(20 * MIN)), sys("Labels changed to question by agent (x)", iso(20 * MIN)), director("Директор: принять вариант A")],
    });
    for (const runs of [later, []]) {
      const actions = decideOn(question, runs);
      expect(of(actions, "setStatus")).toEqual([expect.objectContaining({ taskId: "t-PLG-5", status: "todo", removeLabels: ["question"] })]);
      expect(of(actions, "setStatus")[0]?.addLabels).toBeUndefined();
      expect(statusEvents(actions)[0]).toContain("ответ (директор) на вопрос");
    }
    // Returns within maxReworks are no dispute either.
    expect(of(decideOn(question, rounds().slice(0, 4)), "setStatus")[0]).toMatchObject({ status: "todo", removeLabels: ["question"] });
  });

  it("disputeDecision reads the three answers", () => {
    expect(disputeDecision("принять как есть — сделано")).toBe("accept");
    expect(disputeDecision("«Принять как есть»")).toBe("accept");
    expect(disputeDecision("принять как есть нельзя")).toBe("return");
    expect(disputeDecision("принять как есть не могу, вернуть")).toBe("return");
    expect(disputeDecision("вернуть — что сделать")).toBe("return");
    expect(disputeDecision("покрыть тестом пустой ввод")).toBe("return");
    expect(disputeDecision("отменить")).toBe("cancel");
    expect(disputeDecision("отменяю, уже сделано в PLG-7")).toBe("cancel");
  });
});

describe("ladder: epic plan — the director's «да» approves, the owner's zone or not (PLG-153)", () => {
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

  it("«Директор: да» over the owner's zone → approved, In Progress for the lead; the hand-over and the feed name the item (PLG-153)", () => {
    const LINE = "## План\n1. PLG-7 API\n2. PLG-8 экран\n5. Разовая чистка рабочих копий по списку dry-run\nЗона владельца: да — п. 5, разовая чистка по списку dry-run\n## Журнал решений";
    for (const description of [ZONE, LINE]) {
      const actions = decide(snap({ tasks: [epic(description, [director("Директор: да", iso(5 * MIN))])] }));
      expect(of(actions, "setStatus").find((a) => a.taskId === "t-PLG-9")).toMatchObject({ status: "in_progress", removeLabels: ["approve"] });
      const body = of(actions, "comment")[0]!.body;
      expect(body).toMatch(/^Эстафета: план одобрен \(директор\)/);
      expect(body).toContain("Ждут «да» владельца своими подзадачами");
      expect(body).toContain("«Зона владельца: п. N — что решает владелец»");
      expect(of(actions, "journal").find((j) => j.taskId === "t-PLG-9" && j.event === "status")?.text).toMatch(/^PLG-9: план эпика одобрен \(директор\); ждут «да» владельца своими подзадачами \(1\): /);
      // No notice: nobody above has to approve the plan.
      expect(of(actions, "notify")).toHaveLength(0);
    }
    expect(of(decide(snap({ tasks: [epic(LINE, [director("Директор: да", iso(5 * MIN))])] })), "journal").some((j) => j.text.includes("п. 5, разовая чистка"))).toBe(true);
    // Without the owner's zone the hand-over has no such part.
    expect(of(decide(snap({ tasks: [epic(PLAN, [director("Директор: да")])] })), "comment")[0]!.body).not.toContain("Ждут «да» владельца");
  });

  it("remarks go back to the lead; approve taken off by the owner approves", () => {
    const remarks = decide(snap({ tasks: [epic(PLAN, [director("Директор: порядок наоборот")])] }));
    expect(of(remarks, "setStatus")[0]).toMatchObject({ status: "in_progress", removeLabels: ["approve"] });
    expect(of(remarks, "comment")[0]!.body).toContain("правки к плану (директор");
    const removed = epic(ZONE, [sys("Labels changed to epic, approve by Эстафета", iso(29 * MIN)), sys("Labels changed to epic by You", iso(MIN))], ["epic"]);
    expect(of(decide(snap({ tasks: [removed] })), "setStatus")[0]).toMatchObject({ status: "in_progress" });
    // By the director too, with the owner's zone in the plan (PLG-153); by the relay itself — not.
    const byDirector = epic(ZONE, [sys("Labels changed to epic, approve by Эстафета", iso(29 * MIN)), sys("Labels changed to epic by agent (dir)", iso(MIN))], ["epic"]);
    expect(of(decide(snap({ tasks: [byDirector] })), "setStatus")[0]).toMatchObject({ status: "in_progress" });
    const byRelay = epic(ZONE, [sys("Labels changed to epic, approve by Эстафета", iso(29 * MIN)), sys("Labels changed to epic by Эстафета", iso(MIN))], ["epic"]);
    expect(of(decide(snap({ tasks: [byRelay] })), "setStatus").filter((a) => a.status === "in_progress")).toHaveLength(0);
  });
});

// PLG-153 (owner 28.12, AUT-3): an item of the owner's zone waits for his «да» in its own sub-task;
// the rest of the epic goes on.
describe("ladder: a sub-task with an item of the owner's zone (PLG-153)", () => {
  const LINE = "Зона владельца: п. 5 — разовая чистка рабочих копий по списку dry-run";
  const epicTask = () => task("PLG-19", { status: "in_progress", labels: ["epic"], description: "## План\n5. Чистка (зона владельца)" });
  const sub = (key: string, description: string, comments: CommentView[] = [], patch: Partial<TaskView> = {}) =>
    task(key, { status: "todo", labels: ["task"], parentId: "t-PLG-19", description, createdAt: iso(50 * MIN), comments, ...patch });
  const queued = (tasks: TaskView[]) => buildQueue(snap({ tasks: [epicTask(), ...tasks] })).map((i) => i.task.key);

  it("the line: «п. N — …», «да — п. N …», bold; not «нет», not answered, not «Зона владельца, …», not in fenced code", () => {
    expect(ownerZoneHeldLine(`Зачем: чистка.\n\n${LINE}\n## Готово, когда\n- список`)).toBe("п. 5 — разовая чистка рабочих копий по списку dry-run");
    expect(ownerZoneHeldLine("**Зона владельца:** да — п. 5, чистка")).toBe("п. 5, чистка");
    expect(ownerZoneHeldLine("- Зона владельца: п. 2 — текст /privacy")).toBe("п. 2 — текст /privacy");
    for (const none of [
      "Зона владельца: нет",
      "Зона владельца: нет — правила одобрены владельцем 28.12",
      "Зона владельца: не затронута",
      "Зона владельца: п. 5 — одобрено владельцем 29.12",
      "Зона владельца:",
      "Зона владельца, через директора — до соответствующего шага: цена (DST-23), тексты /privacy",
      "Текст /privacy — зона владельца: ждёт «да» владельца",
      "```\nЗона владельца: п. 5 — пример\n```",
      "",
    ]) {
      expect(ownerZoneHeldLine(none), none).toBeNull();
    }
  });

  it("held: off the queue and todoMin, one decision to the director «зона владельца: п. N — …»; the other sub-tasks go on", () => {
    const held = sub("PLG-60", `Зачем: чистка.\n${LINE}`);
    const free = sub("PLG-61", "Зачем: лимит.\nЗона владельца: нет");
    expect(queued([held, free])).toEqual(["PLG-61"]);
    const actions = decide(snap({ tasks: [epicTask(), held, free] }));
    expect(of(actions, "launchExecutor").map((a) => a.taskId)).not.toContain("t-PLG-60");
    const notice = of(actions, "notify").filter((n) => n.taskKey === "PLG-60");
    expect(notice).toEqual([
      expect.objectContaining({
        channel: "decision",
        onceKey: "notify:owner-zone:t-PLG-60",
        message: expect.stringContaining("зона владельца: п. 5 — разовая чистка рабочих копий по списку dry-run (подзадача эпика PLG-19). До «да» владельца исполнителю не выдаётся"),
      }),
    ]);
    expect(of(actions, "notify").some((n) => n.taskKey === "PLG-61")).toBe(false);
    expect(of(actions, "journal").find((j) => j.taskId === "t-PLG-60")).toMatchObject({ event: "note", onceKey: "owner-zone-held:t-PLG-60" });
    // Not a sub-task: the line holds nothing (the ladder and the labels do that).
    expect(queued([task("PLG-62", { status: "todo", description: LINE })])).toEqual(["PLG-62"]);
    // In Backlog: no notice yet (the queue does not take it anyway).
    expect(of(decide(snap({ tasks: [epicTask(), sub("PLG-63", LINE, [], { status: "backlog" })] })), "notify").filter((n) => n.taskKey === "PLG-63")).toHaveLength(0);
  });

  it("the owner's «да» in it — the bot's button, the app, a recorded «Владелец DD.MM: «…»» — lets it go; a line in the feed", () => {
    const yeses = [
      comment({ kind: "agent", authorName: "agent (telegram)", body: "**Владелец ответил в Telegram**\n> 29.12 10:05: да", createdAt: iso(10 * MIN) }),
      comment({ kind: "user", authorName: "You", body: "да, чистим", createdAt: iso(10 * MIN) }),
      comment({ kind: "agent", authorName: "agent (dir)", threadId: "dir", body: "Владелец 29.12: «да» на список dry-run.", createdAt: iso(10 * MIN) }),
    ];
    for (const yes of yeses) {
      const t = sub("PLG-60", LINE, [yes]);
      expect(queued([t]), yes.body).toEqual(["PLG-60"]);
      const actions = decide(snap({ tasks: [epicTask(), t] }));
      expect(of(actions, "notify").filter((n) => n.taskKey === "PLG-60")).toHaveLength(0);
      expect(of(actions, "journal").find((j) => j.taskId === "t-PLG-60" && j.event === "status")?.text).toBe("PLG-60: «да» владельца по зоне владельца (п. 5 — разовая чистка рабочих копий по списку dry-run) — подзадача в очереди.");
    }
    // A batched answer in another task: «PLG-60: да».
    const batch = task("PLG-1", { status: "backlog", title: "Home", comments: [comment({ kind: "user", authorName: "You", body: "PLG-60: да\nPLG-70: нет", createdAt: iso(10 * MIN) })] });
    expect(buildQueue(snap({ tasks: [epicTask(), batch, sub("PLG-60", LINE)] })).map((i) => i.task.key)).toEqual(["PLG-60"]);
  });

  it("not the owner's «да»: the director's or the lead's «да», the relay's own session, the owner's «нет» → still held", () => {
    expect(queued([sub("PLG-60", LINE, [comment({ kind: "agent", authorName: "agent (dir)", threadId: "dir", body: "Директор: да", createdAt: iso(10 * MIN) })])])).toEqual([]);
    // «Владелец DD.MM: …» from a session of the relay's own run is no record (PLG-132).
    const runAgent = run({ role: "executor", taskId: "t-PLG-60", agentId: "exec-1", startedAt: iso(30 * MIN), endedAt: iso(20 * MIN), outcome: "reported" });
    const fromRun = sub("PLG-60", LINE, [comment({ kind: "agent", authorName: "agent (exec)", threadId: "exec-1", body: "Владелец 29.12: «да».", createdAt: iso(25 * MIN) })]);
    expect(ownerZoneHold([fromRun], fromRun, isOwnerYes, new Set(["exec-1"]))?.held).toBe(true);
    expect(buildQueue(snap({ tasks: [epicTask(), fromRun], taskRuns: new Map([["t-PLG-60", [runAgent]]]) })).map((i) => i.task.key)).toEqual([]);
    // The owner's «нет»: held, one more notice to the director with his words.
    const no = comment({ kind: "user", authorName: "You", body: "нет, сначала покажи список целиком", createdAt: iso(10 * MIN) });
    const t = sub("PLG-60", LINE, [no]);
    expect(queued([t])).toEqual([]);
    const actions = decide(snap({ tasks: [epicTask(), t] }));
    expect(of(actions, "notify").filter((n) => n.taskKey === "PLG-60")).toEqual([
      expect.objectContaining({ channel: "decision", onceKey: `notify:owner-zone-no:${no.id}`, message: expect.stringContaining("владелец ответил по зоне владельца (п. 5 — разовая чистка рабочих копий по списку dry-run) не «да»: «нет, сначала покажи список целиком»") }),
    ]);
    // …then his «да» later: goes.
    expect(queued([sub("PLG-60", LINE, [no, comment({ kind: "user", authorName: "You", body: "да", createdAt: iso(5 * MIN) })])])).toEqual(["PLG-60"]);
    // The line rewritten «Зона владельца: нет — одобрено владельцем 29.12»: goes.
    expect(queued([sub("PLG-60", "Зона владельца: нет — одобрено владельцем 29.12", [no])])).toEqual(["PLG-60"]);
  });
});

// PLG-103: SRC-17 — the executor did not reproduce the bug (relay-executor, «Если это баг» 4), wrote
// «Не воспроизводится…» without «Вопрос:», On Hold + question; the relay skipped it and slept.
describe("ladder: the question label without a «Вопрос:» line still asks (PLG-103)", () => {
  const withProduct = () => config({ product: { preset: "Product" } });
  const NOT_REPRODUCED = "Не воспроизводится. Что пробовал: Pixel 7, Android 15, сборка 1.4.2; шаги из описания — пауза срабатывает.";
  const src17 = (comments: CommentView[] = [comment({ body: NOT_REPRODUCED, createdAt: iso(50 * MIN) })], patch: Partial<TaskView> = {}) =>
    task("PLG-17", {
      status: "on_hold",
      labels: ["bug", "question"],
      comments: [
        ...comments,
        sys("Status changed to On Hold by agent (x)", iso(49 * MIN)),
        sys("Labels changed to bug, question by agent (x)", iso(49 * MIN)),
      ],
      ...patch,
    });

  it("On Hold + question and a comment without «Вопрос:» → the product of the project is launched with it; one line in the feed", () => {
    const actions = decide(snap({ cfg: withProduct(), tasks: [src17()] }));
    expect(of(actions, "launchProduct")).toEqual([expect.objectContaining({ prefix: "PLG", taskIds: ["t-PLG-17"] })]);
    expect(of(actions, "journal").filter((j) => j.text.includes("метка question без комментария «Вопрос:»"))).toEqual([
      expect.objectContaining({ taskId: "t-PLG-17", event: "note", text: expect.stringContaining("вопросом считаю последний комментарий") }),
    ]);
  });

  it("the label with no comment at all → the product too (the label itself is the question)", () => {
    const actions = decide(snap({ cfg: withProduct(), tasks: [src17([])] }));
    expect(of(actions, "launchProduct")).toEqual([expect.objectContaining({ taskIds: ["t-PLG-17"] })]);
    expect(of(actions, "journal").some((j) => j.text.includes("вопрос — сама метка"))).toBe(true);
  });

  it("no product preset, or the product ended without an answer → the director's inbox with the comment's text", () => {
    expect(notices(decide(snap({ tasks: [src17()] })))).toContain("продакта нет, решает директор: (метка question, комментария «Вопрос:» нет — последний комментарий) Не воспроизводится.");
    const ended = run({ role: "product", taskId: "t-PLG-17", reason: "product:PLG:t-PLG-17", presetName: "Product", startedAt: iso(10 * MIN), endedAt: iso(MIN), outcome: "reported" });
    const actions = decide(snap({ cfg: withProduct(), tasks: [src17()], taskRuns: new Map([["t-PLG-17", [ended]]]) }));
    expect(of(actions, "launchProduct")).toHaveLength(0);
    expect(notices(actions)).toContain("продакт PLG не ответил на вопрос — решает директор: (метка question");
  });

  it("an old «Вопрос:» answered earlier does not hide a new question by label", () => {
    const old = [comment({ body: "Вопрос: какой экран первым?", createdAt: iso(58 * MIN) }), director("Продакт: главный", iso(55 * MIN)), comment({ body: NOT_REPRODUCED, createdAt: iso(50 * MIN) })];
    const actions = decide(snap({ cfg: withProduct(), tasks: [src17(old)] }));
    expect(of(actions, "launchProduct")).toEqual([expect.objectContaining({ taskIds: ["t-PLG-17"] })]);
    expect(of(actions, "setStatus")).toHaveLength(0);
  });

  it("answered after it (the product, the director, the owner) → no product; a role's answer returns it to Todo", () => {
    const byProduct = decide(snap({ cfg: withProduct(), tasks: [src17([comment({ body: NOT_REPRODUCED, createdAt: iso(50 * MIN) }), director("Продакт: закрыть, не воспроизводится", iso(5 * MIN))])] }));
    expect(of(byProduct, "launchProduct")).toHaveLength(0);
    expect(of(byProduct, "setStatus")[0]).toMatchObject({ status: "todo", removeLabels: ["question"] });
    // The owner's answer wakes the handoff (§10.3), not the product.
    const byOwner = decide(snap({ cfg: withProduct(), tasks: [src17([comment({ body: NOT_REPRODUCED, createdAt: iso(50 * MIN) }), owner("закрыть", iso(5 * MIN))])] }));
    expect(of(byOwner, "launchProduct")).toHaveLength(0);
  });

  it("the label put by the relay itself (the third return → the director) does not wake the product", () => {
    const third = task("PLG-17", {
      status: "on_hold",
      labels: ["question"],
      comments: [
        comment({ body: "Вердикт: вернуть — пустой ввод не покрыт", createdAt: iso(12 * MIN) }),
        sys("Status changed to On Hold by Эстафета", iso(10 * MIN)),
        sys("Labels changed to question by Эстафета", iso(10 * MIN)),
        comment({ kind: "system", authorName: "Эстафета", body: "Эстафета: третий возврат — решение за директором.", createdAt: iso(10 * MIN) }),
      ],
    });
    const actions = decide(snap({ cfg: withProduct(), tasks: [third] }));
    expect(of(actions, "launchProduct")).toHaveLength(0);
    expect(of(actions, "notify")).toHaveLength(0);
  });

  it("the label alone next to owner or approve (waiting for the owner, acceptance up the ladder) wakes nobody", () => {
    for (const labels of [["owner", "question"], ["approve", "question", "task"]]) {
      const actions = decide(snap({ cfg: withProduct(), tasks: [src17(undefined, { labels })] }));
      expect(of(actions, "launchProduct")).toHaveLength(0);
      expect(of(actions, "notify")).toHaveLength(0);
    }
    // A «Вопрос:» line still goes to the product, as before.
    const line = src17([comment({ body: "Вопрос: закрыть?", createdAt: iso(50 * MIN) })], { labels: ["owner", "question"] });
    expect(of(decide(snap({ cfg: withProduct(), tasks: [line] })), "launchProduct")).toHaveLength(1);
  });

  // PLG-103 review: a product's comment while handling the question is not a new question — else the
  // product is launched again and the question never reaches the director.
  it("a product's report without an answer escalates to the director, not another product launch", () => {
    const ended = run({ role: "product", taskId: "t-PLG-17", reason: "product:PLG:t-PLG-17", presetName: "Product", startedAt: iso(10 * MIN), endedAt: iso(MIN), outcome: "reported", agentId: "product-agent" });
    const t = src17([
      comment({ body: NOT_REPRODUCED, createdAt: iso(50 * MIN), threadId: "executor-agent" }),
      comment({ body: "Проверил материалы, решения пока нет.", createdAt: iso(2 * MIN), threadId: "product-agent" }),
    ]);
    const actions = decide(snap({ cfg: withProduct(), tasks: [t], taskRuns: new Map([[t.id, [ended]]]) }));
    expect(of(actions, "launchProduct")).toHaveLength(0);
    expect(notices(actions)).toContain("продакт PLG не ответил на вопрос — решает директор: (метка question, комментария «Вопрос:» нет — последний комментарий) Не воспроизводится.");
    // The same without a thread (written by hand, via the CLI): after the question was given, still handling.
    const byHand = src17([
      comment({ body: NOT_REPRODUCED, createdAt: iso(50 * MIN) }),
      comment({ body: "Проверил материалы, решения пока нет.", createdAt: iso(2 * MIN) }),
    ]);
    const again = decide(snap({ cfg: withProduct(), tasks: [byHand], taskRuns: new Map([[byHand.id, [ended]]]) }));
    expect(of(again, "launchProduct")).toHaveLength(0);
    expect(notices(again)).toContain("продакт PLG не ответил на вопрос — решает директор: (метка question, комментария «Вопрос:» нет — последний комментарий) Не воспроизводится.");
  });

  it("a product that failed and left a comment: the attempts still count — the second try, then the director", () => {
    const failed = (startedAt: string, endedAt: string, id: string) =>
      run({ id, role: "product", taskId: "t-PLG-17", reason: "product:PLG:t-PLG-17", presetName: "Product", startedAt, endedAt, outcome: "failed", agentId: id });
    const t = src17([
      comment({ body: NOT_REPRODUCED, createdAt: iso(50 * MIN) }),
      comment({ body: "Начал разбирать…", createdAt: iso(25 * MIN), threadId: "p1" }),
    ]);
    const once = decide(snap({ cfg: withProduct(), tasks: [t], taskRuns: new Map([[t.id, [failed(iso(30 * MIN), iso(20 * MIN), "p1")]]]) }));
    expect(of(once, "launchProduct")).toEqual([expect.objectContaining({ taskIds: ["t-PLG-17"], attempt: 2 })]);
    const twice = decide(snap({ cfg: withProduct(), tasks: [t], taskRuns: new Map([[t.id, [failed(iso(30 * MIN), iso(20 * MIN), "p1"), failed(iso(15 * MIN), iso(5 * MIN), "p2")]]]) }));
    expect(of(twice, "launchProduct")).toHaveLength(0);
    expect(notices(twice)).toContain("продакт PLG дважды не справился — вопрос решает директор: (метка question, комментария «Вопрос:» нет — последний комментарий) Не воспроизводится.");
  });

  it("a really new question after the product's answer goes to the product again", () => {
    const earlier = run({ role: "product", taskId: "t-PLG-17", reason: "product:PLG:t-PLG-17", presetName: "Product", startedAt: iso(55 * MIN), endedAt: iso(52 * MIN), outcome: "reported", agentId: "product-agent" });
    const SECOND = "Шаги уточнил — всё равно не воспроизводится на Pixel 8.";
    const t = task("PLG-17", {
      status: "on_hold",
      labels: ["bug", "question"],
      comments: [
        comment({ body: NOT_REPRODUCED, createdAt: iso(58 * MIN) }),
        sys("Status changed to On Hold by agent (x)", iso(58 * MIN)),
        sys("Labels changed to bug, question by agent (x)", iso(58 * MIN)),
        director("Продакт: уточни шаги у QA и попробуй ещё раз", iso(53 * MIN)),
        sys("Status changed to Todo by agent (product)", iso(53 * MIN)),
        sys("Labels changed to bug by agent (product)", iso(53 * MIN)),
        comment({ body: SECOND, createdAt: iso(20 * MIN) }),
        sys("Status changed to On Hold by agent (y)", iso(20 * MIN)),
        sys("Labels changed to bug, question by agent (y)", iso(20 * MIN)),
      ],
    });
    const actions = decide(snap({ cfg: withProduct(), tasks: [t], taskRuns: new Map([[t.id, [earlier]]]) }));
    expect(of(actions, "launchProduct")).toEqual([expect.objectContaining({ taskIds: ["t-PLG-17"] })]);
    expect(openQuestion(config(), [t], t, "question", [earlier])).toMatchObject({ by: "comment", comment: { body: SECOND } });
  });

  it("openQuestion: a «Вопрос:» line first, else the last own comment, else the label", () => {
    const cfg = config();
    const line = src17([comment({ body: "Вопрос: продакту — не воспроизводится. Закрыть?", createdAt: iso(50 * MIN) })]);
    expect(openQuestion(cfg, [line], line, "question")).toMatchObject({ by: "line" });
    expect(questionText(openQuestion(cfg, [line], line, "question")!)).toBe("продакту — не воспроизводится. Закрыть?");
    const plain = src17();
    expect(openQuestion(cfg, [plain], plain, "question")).toMatchObject({ by: "comment", comment: { body: NOT_REPRODUCED } });
    const bare = src17([]);
    expect(openQuestion(cfg, [bare], bare, "question")).toMatchObject({ by: "label", comment: { body: QUESTION_LABEL_ONLY, createdAt: iso(49 * MIN) } });
    // «К директору:» from the product is not the question.
    const passed = src17([comment({ body: NOT_REPRODUCED, createdAt: iso(50 * MIN) }), director("К директору: решить, закрывать ли", iso(5 * MIN))]);
    expect(openQuestion(cfg, [passed], passed, "question")!.comment.body).toBe(NOT_REPRODUCED);
  });
});

// PLG-238: DST-82 30.12 — the director made the task with question, wrote «Директор: в пачку владельцу 30.12 …
// Вопрос уже наверху, продакту поднимать его второй раз не нужно» and put it On Hold; 8 s later the relay gave
// it to the product as a question by label (the director's comment taken for the question).
describe("ladder: a question the director carried to the owner's batch does not wake the product (PLG-238, DST-82)", () => {
  const withProduct = () => config({ product: { preset: "Product" } });
  const BATCH = "Директор: в пачку владельцу 30.12 — тексты «Конфиденциальность», «Удаление аккаунта» и ответ FAQ о данных, «да / поправь». Вопрос уже наверху, продакту поднимать его второй раз не нужно.";
  const dst82 = (comments: CommentView[] = []) =>
    task("PLG-82", {
      status: "on_hold",
      labels: ["question", "task"],
      comments: [director(BATCH, iso(20 * MIN)), sys("Status changed to On Hold by agent (dir)", iso(20 * MIN - 200)), ...comments],
    });

  it("question from creation, the director's «в пачку владельцу …», On Hold → no product, no notice, stays On Hold", () => {
    const t = dst82();
    const actions = decide(snap({ cfg: withProduct(), tasks: [t] }));
    expect(of(actions, "launchProduct")).toHaveLength(0);
    expect(of(actions, "notify")).toHaveLength(0);
    expect(of(actions, "setStatus").filter((a) => a.taskId === t.id)).toHaveLength(0);
    expect(of(actions, "launchExecutor")).toHaveLength(0);
    expect(openQuestion(config(), [t], t, "question")).toBeNull();
  });

  it("a «Вопрос:» line the director then carried to the batch (or «… question остаётся до ответа владельца») → no product either", () => {
    for (const body of [BATCH, "Директор: это зона владельца — несу владельцу в пачке 30.12.", "Директор: принял. Метка question остаётся до ответа владельца."]) {
      const t = task("PLG-83", {
        status: "on_hold",
        labels: ["question", "task"],
        comments: [
          comment({ authorName: "agent (exec)", threadId: "exec", body: "Вопрос: владельцу — публиковать тексты как есть?", createdAt: iso(30 * MIN) }),
          sys("Status changed to On Hold by agent (exec)", iso(30 * MIN - 100)),
          sys("Labels changed to question, task by agent (exec)", iso(30 * MIN - 100)),
          director(body, iso(20 * MIN)),
        ],
      });
      const actions = decide(snap({ cfg: withProduct(), tasks: [t] }));
      expect(of(actions, "launchProduct"), body).toHaveLength(0);
      expect(of(actions, "notify"), body).toHaveLength(0);
    }
  });

  it("a new «Вопрос:» after the batch line goes to the product again; the owner's answer does not wake it", () => {
    const again = dst82([comment({ authorName: "agent (exec)", threadId: "exec", body: "Вопрос: продакту — какой текст ставить на время, пока владелец не ответил?", createdAt: iso(5 * MIN) })]);
    expect(of(decide(snap({ cfg: withProduct(), tasks: [again] })), "launchProduct")).toEqual([expect.objectContaining({ taskIds: [again.id] })]);
    const answered = dst82([owner("да", iso(5 * MIN))]);
    expect(of(decide(snap({ cfg: withProduct(), tasks: [answered] })), "launchProduct")).toHaveLength(0);
  });

  it("a director's handoff down to the product («Директор: передаю продакту …») still wakes the product", () => {
    const t = task("PLG-84", {
      status: "on_hold",
      labels: ["question", "task"],
      comments: [director("Директор: передаю продакту — решай сам, это обратимо.", iso(20 * MIN)), sys("Status changed to On Hold by agent (dir)", iso(20 * MIN - 200))],
    });
    expect(of(decide(snap({ cfg: withProduct(), tasks: [t] })), "launchProduct")).toEqual([expect.objectContaining({ taskIds: [t.id] })]);
  });
});
