// Fork tests (FORK.md): the epic after slicing (PLG-158, design §16.3–§16.5, server/relay/epic-run.ts).
// A «Ведущему:» of a sub-task reaches the lead as «Вопрос из KEY»; its answer reaches the executor;
// the wait is quiet and bounded by askLeadHoldMinutes; verdicts go to the lead; all sub-tasks closed →
// the final step; one session of the lead goes on up to lead.maxTurns, then writes its journal and is replaced.
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import { allClosedAt, epicInbox, leadAsk, leadCarries, wakes } from "../server/relay/epic-run";
import { leadRunReason, type LeadPhase } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { askLeadHoldText, executorInstructions, leadInstructions } from "../server/relay/prompts";
import type { RelayRun, ResumeRow } from "../server/relay/state";

const NOW = Date.parse("2026-12-29T10:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function config(chainPatch: Record<string, unknown> = {}): RelayConfig {
  const parsed = parseRelayConfig(
    JSON.stringify({
      version: 1,
      notifyCommand: ["notify", "{taskKey}", "{message}"],
      maxAgents: 5,
      chains: [
        {
          id: "factory",
          mode: "live",
          projects: ["PLG"],
          homeTask: "PLG-1",
          handoff: { preset: "Handoff", fallbackPreset: null },
          product: { preset: "Product", fallbackPreset: "Product B" },
          executors: { PLG: { preset: "Dev", fallbackPreset: "Dev B", reviewPresets: ["Review Codex"] } },
          askLeadHoldMinutes: 30,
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
    createdAt: iso(20 * HOUR),
    updatedAt: iso(5 * HOUR),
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
    presetName: patch.role === "reviewer" ? "Review Codex" : patch.role === "product" ? "Product" : "Dev",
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
    reviewCopy: null,
    headRef: null,
    baseBranch: null,
    baseCommit: null,
    ...patch,
  };
}

const agent = (id: string, status = "idle", patch: Partial<LiveAgent> = {}): LiveAgent => ({ id, status, pendingPermissionIds: [], provider: "claude", workspaceId: null, updatedAt: iso(MIN), ...patch });

function snap(patch: Partial<ChainSnapshot> & { tasks?: TaskView[]; cfg?: RelayConfig } = {}): ChainSnapshot {
  const cfg = patch.cfg ?? config();
  const tasks = patch.tasks ?? [];
  const h = tasks.find((t) => t.key === "PLG-1") ?? task("PLG-1", { status: "backlog", title: "Home" });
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
      { id: "p-dev", name: "Dev", providerId: "claude", fallbackPresetIds: [], environmentKind: "new-worktree" },
      { id: "p-dev-b", name: "Dev B", providerId: "codex", fallbackPresetIds: [], environmentKind: "new-worktree" },
      { id: "p-rc", name: "Review Codex", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-h", name: "Handoff", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-pr", name: "Product", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-pr-b", name: "Product B", providerId: "codex", fallbackPresetIds: [] },
    ],
    reviewHeads: new Map(),
    dryRun: false,
    ...patch,
    tasks: tasks.some((t) => t.id === h.id) ? tasks : [...tasks, h],
  } as ChainSnapshot;
}

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const leads = (actions: Action[]) => of(actions, "launchLead");
const labelsBy = (list: string, at: string, by = "agent (x)") => comment({ kind: "system", authorName: "Tasks", body: `Labels changed to ${list} by ${by}`, createdAt: at });

// PLG-19-like: an epic In Progress, sliced 5 hours ago by the relay's lead; its sub-tasks.
const EPIC = "t-PLG-19";
const leadRun = (phase: LeadPhase, patch: Partial<RelayRun> = {}) => run({ role: "product", taskId: EPIC, reason: leadRunReason("PLG", EPIC, phase), ...patch });
const sliced = () => leadRun("slice", { startedAt: iso(5 * HOUR), endedAt: iso(5 * HOUR - 10 * MIN), outcome: "reported", agentId: "lead-slice" });
const epic = (patch: Partial<TaskView> = {}) => task("PLG-19", { status: "in_progress", labels: ["epic"], title: "Живая доска", description: "## План\n…\nЗона владельца: нет", ...patch });
const sub = (key: string, patch: Partial<TaskView> = {}) => task(key, { parentId: EPIC, labels: ["task"], ...patch });
// The executor's question in PLG-158 10 minutes ago, ask-lead on, the turn over.
const askComment = () => comment({ body: "Ведущему: делать «Проверку эпика» сейчас или после архива?", threadId: "exec", createdAt: iso(10 * MIN) });
const asking = (extra: CommentView[] = [], patch: Partial<TaskView> = {}) =>
  sub("PLG-158", { status: "in_progress", labels: ["task", "ask-lead"], comments: [askComment(), labelsBy("task, ask-lead", iso(10 * MIN) , "agent (exec)"), ...extra], ...patch });
const execRun = (patch: Partial<RelayRun> = {}) => run({ role: "executor", taskId: "t-PLG-158", agentId: "exec", workspaceId: "w-exec", startedAt: iso(HOUR), turns: 1, lastTurn: "completed", lastTurnAt: iso(9 * MIN), ...patch });

describe("PLG-158: the epic after slicing — pure parts", () => {
  it("leadAsk: the newest «Ведущему:» and the first answer — «Ведущий:», a lead's session, the owner; not the asker's own next comment", () => {
    const q = askComment();
    const own = comment({ body: "Пока жду, читаю код.", threadId: "exec", createdAt: iso(8 * MIN) });
    const t = sub("PLG-158", { labels: ["ask-lead"], comments: [q, own] });
    expect(leadAsk(t, new Set(), "ask-lead")).toEqual({ question: q, answer: null, removed: null });
    const byLine = comment({ kind: "user", authorName: "cli", body: "Ведущий: после архива.", createdAt: iso(5 * MIN) });
    expect(leadAsk({ ...t, comments: [q, own, byLine] }, new Set(), "ask-lead")?.answer).toBe(byLine);
    const bySession = comment({ body: "После архива, PLG-159 первой.", threadId: "lead-1", createdAt: iso(5 * MIN) });
    expect(leadAsk({ ...t, comments: [q, bySession] }, new Set(["lead-1"]), "ask-lead")?.answer).toBe(bySession);
    expect(leadAsk({ ...t, comments: [q, bySession] }, new Set(), "ask-lead")?.answer).toBeNull();
    expect(leadAsk(sub("PLG-158", { comments: [own] }), new Set(), "ask-lead")).toBeNull();
  });

  it("epicInbox: open questions (fresh since the cursor or riding along), verdicts since the cursor; nothing but questions for an epic never led", () => {
    const q = asking();
    const accepted = run({ role: "reviewer", taskId: "t-PLG-157", endedAt: iso(HOUR), outcome: "accepted", reportCommentId: "c-verdict" });
    const old = run({ role: "reviewer", taskId: "t-PLG-157", endedAt: iso(6 * HOUR), outcome: "returned" });
    const runsOf = (id: string) => (id === "t-PLG-157" ? [old, accepted] : []);
    const subs = [q, sub("PLG-157", { status: "done" })];
    const items = epicInbox({ subs, runsOf, leadAgents: new Set(), askLeadLabel: "ask-lead", cursor: iso(5 * HOUR) });
    expect(items.map((i) => i.kind)).toEqual(["verdict", "question"]);
    expect(items[1]).toMatchObject({ kind: "question", key: "PLG-158", fresh: true, text: "делать «Проверку эпика» сейчас или после архива?" });
    expect(wakes(items)).toBe(true);
    // The question is older than the last turn: it rides along, it does not wake the lead by itself.
    const later = epicInbox({ subs: [q], runsOf, leadAgents: new Set(), askLeadLabel: "ask-lead", cursor: iso(5 * MIN) });
    expect(later).toEqual([expect.objectContaining({ kind: "question", fresh: false })]);
    expect(wakes(later)).toBe(false);
    expect(epicInbox({ subs, runsOf, leadAgents: new Set(), askLeadLabel: "ask-lead", cursor: null }).map((i) => i.kind)).toEqual(["question"]);
    expect(leadCarries(items)).toBe(": вердикт PLG-157 (принято), Вопрос из PLG-158");
  });

  it("allClosedAt: the newest close of all sub-tasks; null with one open", () => {
    const done = sub("PLG-156", { status: "done", comments: [comment({ kind: "system", authorName: "Эстафета", body: "Status changed to Done by Эстафета", createdAt: iso(2 * HOUR) })] });
    const canceled = sub("PLG-160", { status: "canceled", updatedAt: iso(HOUR) });
    expect(allClosedAt([done, canceled])).toBe(iso(HOUR));
    expect(allClosedAt([done, sub("PLG-161")])).toBeNull();
    expect(allClosedAt([])).toBeNull();
  });

  it("lead.maxTurns: 40 by default, set in relay.json", () => {
    expect(config().chains[0]!.lead.maxTurns).toBe(40);
    expect(config({ lead: { maxTurns: 3, preset: "old" } }).chains[0]!.lead.maxTurns).toBe(3);
  });

  it("prompts: «Вопрос из KEY» with the answer by --notify; the final step; the wrap; a successor; the continuation after ask-lead", () => {
    const base = { chain: "factory", skill: "ahq-product", prefix: "PLG", key: "PLG-19", title: "Живая доска" };
    const text = leadInstructions({ ...base, phase: "run", items: [{ kind: "question", taskId: "t", key: "PLG-158", at: iso(MIN), commentId: "c-1", text: "сейчас или потом?", fresh: true }] });
    expect(text).toContain("Вопрос из PLG-158 (комментарий c-1): «сейчас или потом?»");
    expect(text).toContain('paseo-tasks comment PLG-158 --notify --body "Ведущий: …"');
    expect(text).toContain("Ты — ведущий эпика PLG-19");
    // Cannot decide (PLG-176): the executor gets «пока …» to act on, not «жди ответа» — the answer takes ask-lead off.
    expect(text).toContain("«Ведущий: вопрос ушёл выше — пока <что делать без ответа: временное решение или „эту часть отложи, остальное сдай“>» с `--notify`");
    expect(text).toContain("исполнитель продолжит по «пока», а не будет ждать");
    expect(text).not.toContain("жди ответа");
    const short = leadInstructions({ ...base, phase: "run", continued: true, items: [{ kind: "verdict", taskId: "t", key: "PLG-157", at: iso(MIN), commentId: "c-2", verdict: "accepted", detail: null }] });
    expect(short).not.toContain("Ты — ведущий эпика");
    expect(short).toContain("Вердикт проверяющего по PLG-157: принято (Done), комментарий c-2. Строка в журнал решений");
    expect(leadInstructions({ ...base, phase: "final" })).toContain("Проверка эпика");
    expect(leadInstructions({ ...base, phase: "wrap", turns: 40, maxTurns: 40 })).toContain("Допиши журнал решений");
    expect(leadInstructions({ ...base, phase: "run", successor: true })).toContain("Ты новый ведущий эпика PLG-19");
    expect(executorInstructions({ chain: "factory", key: "PLG-158", skill: "x", resume: { reason: "ask-lead", reportCommentId: "c-rep", note: null, sameWorkspace: true } })).toContain("Продолжение: ты спросил ведущего эпика");
  });
});

describe("PLG-158: a question to the lead", () => {
  it("«Ведущему:» + ask-lead in a sub-task → the lead is started with «Вопрос из PLG-158» (a new session: none goes on)", () => {
    const actions = decide(snap({ tasks: [epic(), asking()], taskRuns: new Map([[EPIC, [sliced()]], ["t-PLG-158", [execRun()]]]), openRuns: [execRun()], live: new Map([["exec", agent("exec")]]) }));
    const launch = leads(actions);
    expect(launch).toEqual([expect.objectContaining({ taskId: EPIC, phase: "run", attempt: 1, successor: false })]);
    expect(launch[0]!.items).toEqual([expect.objectContaining({ kind: "question", key: "PLG-158", fresh: true })]);
    // The executor waits quietly: no «отчитайся» while it asks its lead.
    expect(of(actions, "send")).toHaveLength(0);
    expect(of(actions, "closeRun")).toHaveLength(0);
  });

  it("the lead's session of the last turn is idle → it goes on (a new run on it); a session in error or at work → no reuse", () => {
    const lastTurn = leadRun("run", { startedAt: iso(3 * HOUR), endedAt: iso(3 * HOUR - 5 * MIN), outcome: "reported", agentId: "lead-1" });
    const runs = new Map([[EPIC, [sliced(), lastTurn]], ["t-PLG-158", [execRun()]]]);
    const go = (status: string) => leads(decide(snap({ tasks: [epic(), asking()], taskRuns: runs, openRuns: [execRun()], live: new Map([["exec", agent("exec")], ["lead-1", agent("lead-1", status)]]) })));
    expect(go("idle")).toEqual([expect.objectContaining({ phase: "run", agentId: "lead-1", turns: 1, why: "та же сессия ведущего" })]);
    expect(go("error")).toEqual([expect.objectContaining({ phase: "run", successor: true })]);
  });

  it("the lead's answer «Ведущий: …» → ask-lead off; the executor took no turn after it → the relay hands the answer over once", () => {
    const answer = comment({ kind: "user", authorName: "cli", body: "Ведущий: после архива.", createdAt: iso(4 * MIN) });
    const actions = decide(snap({ tasks: [epic(), asking([answer])], taskRuns: new Map([[EPIC, [sliced()]], ["t-PLG-158", [execRun()]]]), openRuns: [execRun()], live: new Map([["exec", agent("exec")]]) }));
    expect(of(actions, "setStatus")).toContainEqual(expect.objectContaining({ taskId: "t-PLG-158", removeLabels: ["ask-lead"] }));
    expect(of(actions, "send")).toEqual([expect.objectContaining({ agentId: "exec", onceKey: `lead-answer-send:${answer.id}` })]);
    expect(of(actions, "send")[0]!.text).toContain("Ведущий: после архива.");
    // The answer is no question any more: no lead for it.
    expect(leads(actions)).toHaveLength(0);
    // Delivered by --notify: the executor took a turn after it — nothing to hand over.
    const took = decide(snap({ tasks: [epic(), asking([answer])], taskRuns: new Map([[EPIC, [sliced()]]]), openRuns: [execRun({ lastTurnAt: iso(MIN) })], live: new Map([["exec", agent("exec")]]) }));
    expect(of(took, "send")).toHaveLength(0);
  });

  it("PLG-176: «Ведущий: вопрос ушёл выше — пока …» is the answer: ask-lead off, handed over, no «отчёт и закончи» later", () => {
    const answer = comment({ kind: "user", authorName: "cli", body: "Ведущий: вопрос ушёл выше — пока сделай без «Проверки эпика», эту часть отложи, остальное сдай.", createdAt: iso(4 * MIN) });
    const ask = leadAsk(asking([answer]), new Set(), "ask-lead");
    expect(ask?.answer?.id).toBe(answer.id);
    const actions = decide(snap({ tasks: [epic(), asking([answer])], taskRuns: new Map([[EPIC, [sliced()]], ["t-PLG-158", [execRun()]]]), openRuns: [execRun()], live: new Map([["exec", agent("exec")]]) }));
    expect(of(actions, "setStatus")).toContainEqual(expect.objectContaining({ taskId: "t-PLG-158", removeLabels: ["ask-lead"] }));
    expect(of(actions, "send")).toEqual([expect.objectContaining({ agentId: "exec", onceKey: `lead-answer-send:${answer.id}` })]);
    expect(of(actions, "send")[0]!.text).toContain("пока сделай без «Проверки эпика»");
    expect(leads(actions)).toHaveLength(0);
    // Past askLeadHoldMinutes since the question the answer stands: no «отчёт и закончи» for it.
    const old = asking([], { comments: [comment({ body: "Ведущему: сейчас или потом?", threadId: "exec", createdAt: iso(40 * MIN) }), { ...answer, createdAt: iso(35 * MIN) }] });
    const later = decide(snap({ tasks: [epic(), old], taskRuns: new Map([[EPIC, [sliced()]]]), openRuns: [execRun({ lastTurnAt: iso(34 * MIN) })], live: new Map([["exec", agent("exec")]]) }));
    expect(of(later, "send").map((a) => a.text)).not.toContain(askLeadHoldText(30));
  });

  it("no answer longer than askLeadHoldMinutes → «отчёт и закончи»; after that turn → Todo + ask-lead, resume, the session archived", () => {
    const longAgo = (extra: Partial<RelayRun> = {}) => execRun({ lastTurnAt: iso(35 * MIN), ...extra });
    const old = asking([], { comments: [comment({ body: "Ведущему: сейчас или потом?", threadId: "exec", createdAt: iso(40 * MIN) })] });
    // The lead had the question already (its turn ended without an answer): nothing wakes it again.
    const answered = leadRun("run", { startedAt: iso(38 * MIN), endedAt: iso(36 * MIN), outcome: "reported", agentId: "lead-1" });
    const runs = new Map([[EPIC, [sliced(), answered]]]);
    const first = decide(snap({ tasks: [epic(), old], taskRuns: runs, openRuns: [longAgo()], live: new Map([["exec", agent("exec")]]) }));
    expect(of(first, "send")).toEqual([expect.objectContaining({ agentId: "exec", text: askLeadHoldText(30), nudgeRunId: expect.any(String), nudgeTurns: 1 })]);
    expect(of(first, "closeRun")).toHaveLength(0);
    expect(leads(first)).toHaveLength(0);
    // The report turn after the message is over.
    const report = comment({ body: "Отчёт: успел A, ветка feat/x, коммит abc. Нужен ответ на вопрос выше.", threadId: "exec", createdAt: iso(2 * MIN) });
    const second = decide(snap({ tasks: [epic(), { ...old, comments: [...old.comments, report] }], taskRuns: runs, openRuns: [longAgo({ nudgeTurns: 1, turns: 2, lastTurnAt: iso(MIN) })], live: new Map([["exec", agent("exec")]]) }));
    expect(of(second, "closeRun")).toEqual([expect.objectContaining({ outcome: "waiting", detail: "ждёт ответа ведущего", reportCommentId: report.id })]);
    expect(of(second, "setStatus")).toContainEqual(expect.objectContaining({ taskId: "t-PLG-158", status: "todo" }));
    expect(of(second, "putResume")).toEqual([expect.objectContaining({ resume: expect.objectContaining({ taskId: "t-PLG-158", reason: "ask-lead", workspaceId: "w-exec", reportCommentId: report.id }) })]);
    expect(of(second, "archiveAgent")).toEqual([expect.objectContaining({ agentId: "exec", archiveOwnWorkspace: false })]);
  });

  it("Todo + ask-lead stays off the queue; the answer takes the label off and the resume carries it on", () => {
    const todo = asking([], { status: "todo" });
    const resume: ResumeRow = { taskId: "t-PLG-158", reason: "ask-lead", workspaceId: "w-exec", reportCommentId: "c-rep", note: null, createdAt: iso(5 * MIN) };
    const lastTurn = leadRun("run", { startedAt: iso(9 * MIN), endedAt: iso(8 * MIN), outcome: "reported", agentId: "lead-1" });
    const waiting = decide(snap({ tasks: [epic(), todo], taskRuns: new Map([[EPIC, [sliced(), lastTurn]]]), resumes: [resume] }));
    expect(of(waiting, "launchExecutor")).toHaveLength(0);
    const answer = comment({ body: "Ведущий: после архива.", threadId: "lead-1", createdAt: iso(MIN) });
    const answered = decide(snap({ tasks: [epic(), asking([answer], { status: "todo" })], taskRuns: new Map([[EPIC, [sliced(), lastTurn]]]), resumes: [resume] }));
    expect(of(answered, "setStatus")).toContainEqual(expect.objectContaining({ taskId: "t-PLG-158", removeLabels: ["ask-lead"] }));
    expect(of(answered, "journal").map((j) => j.text)).toContainEqual(expect.stringContaining("PLG-158: ведущий ответил на «Ведущему:»"));
    // The next pass, label off: the queue takes it as a continuation.
    const next = decide(snap({ tasks: [epic(), sub("PLG-158", { status: "todo", comments: [askComment(), answer] })], taskRuns: new Map([[EPIC, [sliced(), lastTurn]]]), resumes: [resume] }));
    expect(of(next, "launchExecutor")).toEqual([expect.objectContaining({ taskId: "t-PLG-158", reason: "resume", resume: expect.objectContaining({ reason: "ask-lead" }) })]);
  });

  it("the reviewer asks its lead in In Review: no verdict reminder while it waits; after the hold — the usual one", () => {
    const review = sub("PLG-158", { status: "in_review", labels: ["task", "ask-lead"], comments: [comment({ body: "Ведущему: проверять архив вместе?", threadId: "rev", createdAt: iso(10 * MIN) })] });
    const rev = (lastTurnAt: string) => run({ role: "reviewer", taskId: "t-PLG-158", agentId: "rev", startedAt: iso(HOUR), turns: 1, lastTurn: "completed", lastTurnAt });
    const live = new Map([["rev", agent("rev")]]);
    const quiet = decide(snap({ tasks: [epic(), review], taskRuns: new Map([[EPIC, [sliced()]]]), openRuns: [rev(iso(9 * MIN))], live }));
    expect(of(quiet, "send")).toHaveLength(0);
    expect(leads(quiet)).toEqual([expect.objectContaining({ phase: "run", items: [expect.objectContaining({ kind: "question", key: "PLG-158" })] })]);
    const late = { ...review, comments: [comment({ body: "Ведущему: проверять архив вместе?", threadId: "rev", createdAt: iso(40 * MIN) })] };
    expect(of(decide(snap({ tasks: [epic(), late], taskRuns: new Map([[EPIC, [sliced()]]]), openRuns: [rev(iso(39 * MIN))], live })), "send")).toEqual([expect.objectContaining({ agentId: "rev", onceKey: expect.stringMatching(/^verdict-request:/) })]);
  });

  it("«Ведущему:» on a task with no epic of the relay → told once to ask up the ladder", () => {
    const lone = task("PLG-170", { status: "in_progress", labels: ["task", "ask-lead"], comments: [comment({ body: "Ведущему: как быть?", threadId: "solo", createdAt: iso(5 * MIN) })] });
    const open = run({ role: "executor", taskId: "t-PLG-170", agentId: "solo", turns: 1, lastTurn: "completed", lastTurnAt: iso(4 * MIN) });
    const actions = decide(snap({ tasks: [lone], openRuns: [open], live: new Map([["solo", agent("solo")]]) }));
    expect(of(actions, "comment")).toEqual([expect.objectContaining({ taskId: "t-PLG-170", body: expect.stringContaining("Спроси по лестнице") })]);
    expect(of(actions, "send")).toEqual([expect.objectContaining({ agentId: "solo", text: expect.stringContaining("Спроси по лестнице") })]);
    expect(leads(actions)).toHaveLength(0);
  });
});

describe("PLG-158: verdicts, the final step, the lead's own question, failures", () => {
  it("a verdict on a sub-task after the lead's last turn → the lead with «вердикт PLG-157 (принято)»; one before it → nothing", () => {
    const verdict = run({ role: "reviewer", taskId: "t-PLG-157", endedAt: iso(HOUR), outcome: "accepted", reportCommentId: "c-v" });
    const subs = [sub("PLG-157", { status: "done" }), sub("PLG-159", { status: "todo" })];
    const actions = decide(snap({ tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced()]], ["t-PLG-157", [verdict]]]) }));
    expect(leads(actions)).toEqual([expect.objectContaining({ phase: "run", items: [expect.objectContaining({ kind: "verdict", key: "PLG-157", verdict: "accepted", commentId: "c-v" })] })]);
    const took = leadRun("run", { startedAt: iso(50 * MIN), endedAt: iso(45 * MIN), outcome: "reported", agentId: "lead-1" });
    expect(leads(decide(snap({ tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced(), took]], ["t-PLG-157", [verdict]]]) })))).toHaveLength(0);
    // A failed turn did not take it: the retry on a new session, attempt 2, the fallback preset.
    const failed = leadRun("run", { startedAt: iso(50 * MIN), endedAt: iso(45 * MIN), outcome: "failed", agentId: "lead-1", presetName: "Product" });
    expect(leads(decide(snap({ tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced(), failed]], ["t-PLG-157", [verdict]]]) })))).toEqual([
      expect.objectContaining({ phase: "run", attempt: 2, presetName: "Product B", successor: true }),
    ]);
    // Two failures: the director.
    const twice = [failed, { ...failed, id: "r-f2", startedAt: iso(40 * MIN) }];
    const given = decide(snap({ tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced(), ...twice]], ["t-PLG-157", [verdict]]]) }));
    expect(leads(given)).toHaveLength(0);
    expect(of(given, "notify")).toEqual([expect.objectContaining({ message: expect.stringContaining("ведущий эпика дважды не справился (ход эпика)") })]);
  });

  it("all sub-tasks Done/Canceled → the final step once; «Проверка эпика» opened by it and closed → the final step again", () => {
    const subs = [sub("PLG-156", { status: "done", updatedAt: iso(2 * HOUR) }), sub("PLG-160", { status: "canceled", updatedAt: iso(HOUR) })];
    expect(leads(decide(snap({ tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced()]]]) })))).toEqual([expect.objectContaining({ phase: "final", items: [] })]);
    const final = leadRun("final", { startedAt: iso(50 * MIN), endedAt: iso(40 * MIN), outcome: "reported", agentId: "lead-1" });
    expect(leads(decide(snap({ tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced(), final]]]) })))).toHaveLength(0);
    const check = sub("PLG-180", { status: "done", title: "Проверка эпика", updatedAt: iso(10 * MIN) });
    expect(leads(decide(snap({ tasks: [epic(), ...subs, check], taskRuns: new Map([[EPIC, [sliced(), final]]]), live: new Map([["lead-1", agent("lead-1")]]) })))).toEqual([
      expect.objectContaining({ phase: "final", agentId: "lead-1" }),
    ]);
  });

  it("the lead's «Вопрос:» in a turn after slicing waits up the ladder; «Директор: …» → question off, the answer to the lead", () => {
    const turn = leadRun("run", { startedAt: iso(HOUR), endedAt: iso(50 * MIN), outcome: "reported", agentId: "lead-1" });
    const asked = comment({ body: "Вопрос: директору — архив раньше влить и закрыть?", threadId: "lead-1", createdAt: iso(55 * MIN) });
    const waiting = epic({ labels: ["epic", "question"], comments: [asked, labelsBy("epic, question", iso(55 * MIN), "agent (lead-1)")] });
    const subs = [sub("PLG-159")];
    expect(leads(decide(snap({ tasks: [waiting, ...subs], taskRuns: new Map([[EPIC, [sliced(), turn]]]) })))).toHaveLength(0);
    const answer = comment({ kind: "user", authorName: "cli", body: "Директор: архив первым.", createdAt: iso(5 * MIN) });
    const answered = decide(snap({ tasks: [{ ...waiting, comments: [...waiting.comments, answer] }, ...subs], taskRuns: new Map([[EPIC, [sliced(), turn]]]), live: new Map([["lead-1", agent("lead-1")]]) }));
    expect(of(answered, "setStatus")).toContainEqual(expect.objectContaining({ taskId: EPIC, removeLabels: ["question"] }));
    expect(leads(answered)).toEqual([expect.objectContaining({ phase: "run", agentId: "lead-1", items: [expect.objectContaining({ kind: "answer", who: "директор", commentId: answer.id })] })]);
  });

  it("lead.maxTurns: the idle session that made them gets the wrap; the wrap over → archived, «заменён»; the next event → a new lead", () => {
    const cfg = config({ lead: { maxTurns: 2 } });
    const t1 = leadRun("run", { startedAt: iso(3 * HOUR), endedAt: iso(3 * HOUR - MIN), outcome: "reported", agentId: "lead-1" });
    const t2 = leadRun("run", { startedAt: iso(2 * HOUR), endedAt: iso(2 * HOUR - MIN), outcome: "reported", agentId: "lead-1" });
    const subs = [sub("PLG-159")];
    const wrap = decide(snap({ cfg, tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced(), t1, t2]]]), live: new Map([["lead-1", agent("lead-1")]]) }));
    expect(leads(wrap)).toEqual([expect.objectContaining({ phase: "wrap", agentId: "lead-1", turns: 2, maxTurns: 2 })]);
    // The wrap turn ends: closed, archived, «заменён» in the feed.
    const open = leadRun("wrap", { startedAt: iso(10 * MIN), agentId: "lead-1", turns: 1, lastTurn: "completed", lastTurnAt: iso(5 * MIN) });
    const done = decide(snap({ cfg, tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced(), t1, t2, open]]]), openRuns: [open], live: new Map([["lead-1", agent("lead-1")]]) }));
    expect(of(done, "closeRun")).toEqual([expect.objectContaining({ runId: open.id, outcome: "reported" })]);
    expect(of(done, "archiveAgent")).toEqual([expect.objectContaining({ agentId: "lead-1" })]);
    expect(of(done, "journal").map((j) => j.text)).toContainEqual(expect.stringContaining("Ведущий эпика PLG-19 заменён после 3 ходов (предел 2)"));
    // A run turn ends: the session is kept for the next event (not archived).
    const runOpen = leadRun("run", { startedAt: iso(10 * MIN), agentId: "lead-1", turns: 1, lastTurn: "completed", lastTurnAt: iso(5 * MIN) });
    const kept = decide(snap({ cfg, tasks: [epic(), ...subs], taskRuns: new Map([[EPIC, [sliced(), runOpen]]]), openRuns: [runOpen], live: new Map([["lead-1", agent("lead-1")]]) }));
    expect(of(kept, "closeRun")).toEqual([expect.objectContaining({ runId: runOpen.id, outcome: "reported" })]);
    expect(of(kept, "archiveAgent")).toHaveLength(0);
    // After the wrap the session is gone: a question brings a new lead.
    const closedWrap = { ...open, endedAt: iso(4 * MIN), outcome: "reported" as const };
    const next = decide(snap({ cfg, tasks: [epic(), asking()], taskRuns: new Map([[EPIC, [sliced(), t1, t2, closedWrap]]]), openRuns: [execRun()], live: new Map([["exec", agent("exec")]]) }));
    expect(leads(next)).toEqual([expect.objectContaining({ phase: "run", successor: true, items: [expect.objectContaining({ kind: "question", key: "PLG-158" })] })]);
  });
});
