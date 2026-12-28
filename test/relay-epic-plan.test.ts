// Fork tests (FORK.md): the epic plan's owner zone and the owner's word recorded by an agent
// (PLG-132). PLG-50, 28.12: the owner approved the plan, the director wrote «Директор: да» twice
// (19:06 and 19:11), and the relay refused both times over lines of the decisions journal.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import { OWNER_RECORD_LINE, recordedOwnerAnswers } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, TaskView } from "../server/relay/model";
import { isOwnerYes, planOwnerZone } from "../server/relay/prompts";
import type { RelayRun } from "../server/relay/state";

const NOW = Date.parse("2026-12-28T14:15:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const at = (time: string) => `2026-12-28T${time}.000Z`;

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

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const sys = (body: string, createdAt: string, authorName = "Tasks") => comment({ kind: "system", authorName, body, createdAt });
const relay = (body: string, createdAt: string) => sys(body, createdAt, "Эстафета");
const director = (body: string, createdAt = iso(MIN)) => comment({ kind: "agent", authorName: "agent (dir)", threadId: "dir", body, createdAt });
const notices = (actions: Action[]) => of(actions, "notify").map((n) => n.message).join("\n");

// The PLG-50 description as of 28.12 19:09, abridged: every heading and every line that mentions the
// owner, his zone, a decision or the journal is verbatim; the rest of the text is cut to «(…)» (the
// fork is public). The full description was checked the same way in the PLG-132 report.
const FIXTURE = readFileSync(join(__dirname, "fixtures", "plg-50-description-2026-12-28-1909.md"), "utf8");

describe("planOwnerZone: only the plan's own items (PLG-132)", () => {
  it("PLG-50 in its 28.12 19:09 edition has no item of the owner's zone", () => {
    expect(FIXTURE).toContain("Зона владельца: нет.");
    expect(FIXTURE).toContain("строка «Зона владельца: нет.», план по существу не менялся");
    expect(planOwnerZone(FIXTURE)).toEqual([]);
  });

  it("PLG-50 in its 28.12 19:06 edition: «Что решить», «Зона владельца: да — … владелец ответил», journal lines are no items", () => {
    const edition = [
      "## Что решить в плане (продакт)",
      "- Права отправки: что агент шлёт без «да» владельца, что — только после одобрения. Это зона владельца (`ahq-owner-zones`) — план утверждает владелец.",
      "## План",
      "1. Google: support@ и доступ к Gmail API",
      "Зона владельца: да — правила отправки без «да» и лимит 10 писем в час; владелец ответил «да» 28.12, повторно не нести. Новых пунктов зоны владельца в правке нет (Pub/Sub, требующий платёжный аккаунт GCP, не берём).",
      "## Журнал решений",
      "- 2026-12-27 · план: support@ — бесплатный алиас admin@: платный пользователь не нужен — в зону владельца не идёт.",
      "- 2026-12-28 · правка под владельца: Pub/Sub требует платёжный аккаунт (деньги — зона владельца), а скорость та же.",
    ].join("\n");
    expect(planOwnerZone(edition)).toEqual([]);
  });

  it("real items still count; «нет» with an explanation does not", () => {
    expect(planOwnerZone("## План\n1. PLG-7 API\n2. Публикация в Play (зона владельца: публичное)")).toEqual(["2. Публикация в Play (зона владельца: публичное)"]);
    const bold = "- **Зона владельца: правила отправки писем агентами без «да» и лимит в час** (права агентов, публичное от имени компании).";
    expect(planOwnerZone(`## План\n### Как устроено\n${bold}\n## Журнал решений\n- 27.12 · зона владельца: правила`)).toEqual([bold]);
    for (const none of ["Зона владельца: нет", "Зона владельца: нет.", "Зона владельца: нет — правила одобрены 28.12", "**Зона владельца:** нет, выкладка — PLG-59", "Зона владельца — нет", "Зона владельца: —", "Пунктов зоны владельца нет.", "Без зоны владельца."]) {
      expect(planOwnerZone(`## План\n1. PLG-7\n${none}`), none).toEqual([]);
    }
    // A line with «нет» elsewhere and a real mention still counts.
    expect(planOwnerZone("## План\n2. Оплата Pub/Sub — зона владельца, денег в бюджете нет")).toHaveLength(1);
  });

  it("without a «План» heading: all but the journal and «Что решить»", () => {
    const text = "1. PLG-7 API\n2. Выкладка (зона владельца: публичное)\n## Что решить\n- зона владельца: кто платит\n## Журнал решений\n- зона владельца: старое";
    expect(planOwnerZone(text)).toEqual(["2. Выкладка (зона владельца: публичное)"]);
    expect(planOwnerZone("")).toEqual([]);
  });
});

describe("the owner's word recorded by an agent (PLG-132)", () => {
  it("«Владелец DD.MM: …» is a record; a remark about the owner is not", () => {
    expect(OWNER_RECORD_LINE.exec("Владелец 28.12: «утверждаю» — переписанный план утверждён.")?.[2]).toBe("«утверждаю» — переписанный план утверждён.");
    expect(OWNER_RECORD_LINE.exec("**Владелец ответил 28.12 17:05:** «да» на правила отправки")?.[2]).toBe("«да» на правила отправки");
    expect(OWNER_RECORD_LINE.test("Владелец голосом 28.12.2026: да")).toBe(true);
    expect(OWNER_RECORD_LINE.test("Владелец 28.12 (в разговоре о D-U-N-S): «нужно…»")).toBe(false);
    expect(OWNER_RECORD_LINE.test("Владелец сказал, что подумает")).toBe(false);
    expect(OWNER_RECORD_LINE.test("Продакт: владелец 28.12: да")).toBe(false);
  });

  it("«утверждаю» and a quoted «да» are the owner's yes", () => {
    for (const yes of ["«утверждаю» — план утверждён", "Утверждаю.", "«да» на правила", "да", "одобрено"]) expect(isOwnerYes(yes), yes).toBe(true);
    for (const no of ["утверждаю ли? нет", "нет", "давай иначе"]) expect(isOwnerYes(no), no).toBe(no.startsWith("утверждаю"));
  });

  it("the relay's own runs never record the owner's word", () => {
    const t = task("PLG-9", { comments: [comment({ body: "Владелец 28.12: да", threadId: "a-lead", createdAt: iso(MIN) }), comment({ body: "Владелец 28.12: да", threadId: "owner-chat", createdAt: iso(MIN) })] });
    expect(recordedOwnerAnswers(t, "", new Set(["a-lead"])).map((a) => a.comment.threadId)).toEqual(["owner-chat"]);
  });
});

describe("epic plan: PLG-50 on 28.12 (PLG-132)", () => {
  const ZONE = "## План\n1. PLG-7 API\n2. Выкладка в Play (зона владельца: публичное)\n## Журнал решений";
  const epic = (description: string, comments: CommentView[]) =>
    task("PLG-50", { status: "in_review", labels: ["epic", "approve"], description, comments: [sys("Status changed to In Review by agent (lead)", at("12:48:13")), sys("Labels changed to approve, epic by Эстафета", at("12:48:16")), ...comments] });
  const second = () => [
    sys("Status changed to Todo by agent (owner-chat)", at("14:07:29")),
    sys("Status changed to In Review by agent (lead)", at("14:09:35")),
    sys("Labels changed to approve, epic by Эстафета", at("14:09:39")),
  ];

  it("19:09 description: the director's «да» approves the plan", () => {
    const actions = decide(snap({ tasks: [epic(FIXTURE, [...second(), director("Директор: да. План тот же, что я одобрил в 19:06.", at("14:11:44"))])] }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ taskId: "t-PLG-50", status: "in_progress", removeLabels: ["approve"] });
    expect(of(actions, "comment")[0]!.body).toContain("план одобрен (директор)");
    expect(notices(actions)).not.toContain("зона владельца");
  });

  it("the owner's «утверждаю» recorded by the session he said it to approves a plan with his zone", () => {
    const d = director("Директор: да", at("14:06:02"));
    const record = comment({ body: "Владелец 28.12: «утверждаю» — переписанный план утверждён. Принял: продакту нарезать подзадачи.", authorName: "где-то был чат по процессу", threadId: "owner-chat", createdAt: at("14:07:29") });
    const actions = decide(snap({ tasks: [epic(ZONE, [d, record])] }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ status: "in_progress", removeLabels: ["approve"] });
    expect(of(actions, "comment")[0]!.body).toContain("план одобрен (владелец)");
    // The same line from a relay run (the lead) is not the owner's word.
    const lead = run({ role: "product", taskId: "t-PLG-50", agentId: "owner-chat", reason: "lead:PLG:t-PLG-50:plan", startedAt: at("12:45:40"), endedAt: at("12:48:27"), outcome: "reported" });
    const refused = decide(snap({ tasks: [epic(ZONE, [d, record])], taskRuns: new Map([["t-PLG-50", [lead]]]) }));
    expect(of(refused, "setStatus").filter((a) => a.taskId === "t-PLG-50")).toHaveLength(0);
    expect(of(refused, "comment")[0]!.body).toContain("«да» директора не одобряет план");
    // His remark recorded the same way goes back to the lead.
    const remark = comment({ body: "Владелец 28.12: порядок наоборот", threadId: "owner-chat", createdAt: at("14:07:29") });
    expect(of(decide(snap({ tasks: [epic(ZONE, [d, remark])] })), "comment")[0]!.body).toContain("правки к плану (владелец");
  });

  it("refused a second time in a row → one line in the feed, no comment and no notice to the director", () => {
    const first = [director("Директор: да", at("14:06:02")), relay("Эстафета: «да» директора не одобряет план — в нём пункты зоны владельца:\n- …", at("14:06:06"))];
    const once = decide(snap({ tasks: [epic(ZONE, [director("Директор: да", at("14:06:02"))])] }));
    expect(of(once, "comment")).toHaveLength(1);
    expect(notices(once)).toContain("нужен «да» владельца");

    const actions = decide(snap({ tasks: [epic(ZONE, [...first, ...second(), director("Директор: да", at("14:11:44"))])] }));
    expect(of(actions, "comment")).toHaveLength(0);
    expect(of(actions, "notify")).toHaveLength(0);
    expect(of(actions, "setStatus").filter((a) => a.taskId === "t-PLG-50")).toHaveLength(0);
    const lines = of(actions, "journal").filter((j) => j.text.includes("снова не одобряет план"));
    expect(lines).toEqual([expect.objectContaining({ taskId: "t-PLG-50", event: "note", onceKey: `epic-plan-owner-repeat:${first[1]!.id}` })]);
    expect(lines[0]!.text).toContain("Выкладка в Play (зона владельца: публичное)");
    // A third «да» keeps the same key: still one line.
    const third = decide(snap({ tasks: [epic(ZONE, [...first, ...second(), director("Директор: да", at("14:11:44")), director("Директор: да!", at("14:13:00"))])] }));
    expect(of(third, "journal").filter((j) => j.text.includes("снова не одобряет план")).map((j) => j.onceKey)).toEqual([`epic-plan-owner-repeat:${first[1]!.id}`]);
  });

  it("after a hand-over to the lead (remarks) a refusal is a first one again", () => {
    const history = [
      director("Директор: да", at("13:00:00")),
      relay("Эстафета: «да» директора не одобряет план — в нём пункты зоны владельца:\n- …", at("13:00:05")),
      director("Директор: порядок наоборот", at("13:10:00")),
      relay("Эстафета: правки к плану (директор, комментарий x). Ведущему: переделай план и верни эпик в In Review.", at("13:10:05")),
      ...second(),
      director("Директор: да", at("14:11:44")),
    ];
    const actions = decide(snap({ tasks: [epic(ZONE, history)] }));
    expect(of(actions, "comment")[0]!.body).toContain("«да» директора не одобряет план");
    expect(notices(actions)).toContain("нужен «да» владельца");
  });
});
