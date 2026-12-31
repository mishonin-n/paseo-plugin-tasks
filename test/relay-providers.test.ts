// Fork tests (FORK.md): providers switched on and off in relay.json `providers` (PLG-266, owner 31.12).
// An off provider stands in the limit map as out: every role passes its presets over (choose.ts
// avoidLimited), and a role with no preset of another provider waits.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { choosePresetByQuota } from "../server/provider-quota";
import { choosePreset } from "../server/relay/choose";
import { disabledProviders, parseRelayConfig, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { decide } from "../server/relay/decide";
import { urgentRunReason } from "../server/relay/ladder";
import type { Action, ChainSnapshot, CommentView, PresetView, TaskView } from "../server/relay/model";
import { providerLimits, withDisabledProviders } from "../server/relay/provider-limit";
import type { RelayRun } from "../server/relay/state";
import type { Preset } from "../shared/contract";

const NOW = Date.parse("2026-12-31T10:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const OFF = { codex: false };

function config(chainPatch: Record<string, unknown> = {}): RelayConfig {
  const parsed = parseRelayConfig(
    JSON.stringify({
      version: 1,
      notifyCommand: ["notify", "{taskKey}", "{message}"],
      maxAgents: 6,
      chains: [
        {
          id: "factory",
          mode: "live",
          concurrency: 6,
          projects: ["PLG", "DST", "SRC"],
          homeTask: "PLG-1",
          handoff: { preset: "Handoff", fallbackPreset: "Handoff B" },
          product: { preset: "Product", fallbackPreset: "Product B" },
          director: { preset: "Director", fallbackPreset: "Director B", directory: "/hq" },
          executors: {
            PLG: { preset: "Dev", fallbackPreset: "Dev B", reviewPresets: ["Review Codex", "Review Claude"] },
            // As «Dostato · Разработчик»: Codex first, its own fallbacks Claude → GLM.
            DST: { preset: "Dst Dev", reviewPresets: ["Review Codex", "Review Claude"] },
            // Codex alone: nothing else to go to.
            SRC: { preset: "Solo Codex", reviewPresets: ["Review Codex"] },
          },
          timezone: "UTC",
          providers: OFF,
          ...chainPatch,
        },
      ],
    }),
  );
  if (parsed.status !== "ok") throw new Error(parsed.status === "invalid" ? parsed.error : "missing");
  return parsed.config;
}

const PRESETS: PresetView[] = [
  { id: "p-dev", name: "Dev", providerId: "claude", fallbackPresetIds: ["p-dev-b"], environmentKind: "new-worktree" },
  { id: "p-dev-b", name: "Dev B", providerId: "codex", fallbackPresetIds: [], environmentKind: "new-worktree" },
  { id: "p-dst", name: "Dst Dev", providerId: "codex", fallbackPresetIds: ["p-dst-c", "p-dst-g"], environmentKind: "new-worktree" },
  { id: "p-dst-c", name: "Dst Claude", providerId: "claude", fallbackPresetIds: [], environmentKind: "new-worktree" },
  { id: "p-dst-g", name: "Dst GLM", providerId: "zai", fallbackPresetIds: [], environmentKind: "new-worktree" },
  { id: "p-solo", name: "Solo Codex", providerId: "codex", fallbackPresetIds: [], environmentKind: "new-worktree" },
  { id: "p-rc", name: "Review Codex", providerId: "codex", fallbackPresetIds: [] },
  { id: "p-rl", name: "Review Claude", providerId: "claude", fallbackPresetIds: [] },
  { id: "p-rg", name: "Review GLM", providerId: "zai", fallbackPresetIds: [] },
  { id: "p-h", name: "Handoff", providerId: "claude", fallbackPresetIds: [] },
  { id: "p-hb", name: "Handoff B", providerId: "codex", fallbackPresetIds: [] },
  { id: "p-pr", name: "Product", providerId: "claude", fallbackPresetIds: [] },
  { id: "p-pr-b", name: "Product B", providerId: "codex", fallbackPresetIds: [] },
  { id: "p-dir", name: "Director", providerId: "claude", fallbackPresetIds: [] },
  { id: "p-dir-b", name: "Director B", providerId: "codex", fallbackPresetIds: [] },
  { id: "p-dir-g", name: "Director GLM", providerId: "zai", fallbackPresetIds: [] },
] as PresetView[];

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
  const h = tasks.find((t) => t.key === "PLG-1") ?? home();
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
    presets: PRESETS,
    reviewHeads: new Map(),
    dryRun: false,
    ...patch,
    tasks: tasks.some((t) => t.id === h.id) ? tasks : [...tasks, h],
  } as ChainSnapshot;
}

const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);
const holds = (actions: Action[]) => of(actions, "journal").filter((j) => j.text.includes(": ждёт —")).map((j) => j.text);
const inReview = (key: string, patch: Partial<TaskView> = {}) =>
  task(key, { status: "in_review", comments: [comment({ kind: "system", body: "Status changed to In Review by agent (a-x)", createdAt: iso(30 * MIN) })], ...patch });
const executed = (t: TaskView, provider = "claude") => run({ role: "executor", taskId: t.id, endedAt: iso(25 * MIN), outcome: "reported", provider });
// Claude refused for its limit a few minutes ago: out for the window.
const claudeOut = (taskId = "t-PLG-90", ago = 5 * MIN) => run({ role: "executor", taskId, presetName: "Dev", provider: "claude", startedAt: iso(ago + MIN), endedAt: iso(ago), outcome: "failed", detail: "Claude AI usage limit reached" });
const reviewersOf = (tasks: TaskView[], extra: RelayRun[] = [], cfg = config(), provider = "claude") => {
  const taskRuns = new Map<string, RelayRun[]>(tasks.map((t) => [t.id, [executed(t, provider)]]));
  for (const r of extra) taskRuns.set(r.taskId, [...(taskRuns.get(r.taskId) ?? []), r]);
  const actions = decide(snap({ cfg, tasks, taskRuns }));
  return { actions, by: Object.fromEntries(of(actions, "launchReviewer").map((a) => [a.taskId, a])) };
};

describe("relay.json providers (PLG-266)", () => {
  it("reads the section: keys in lower case, no section — all on; a wrong value makes relay.json invalid", () => {
    expect(config({ providers: { Codex: false, claude: true } }).chains[0]!.providers).toEqual({ codex: false, claude: true });
    expect(disabledProviders(config({ providers: { Codex: false, claude: true } }).chains[0]!)).toEqual(["codex"]);
    expect(disabledProviders(config({ providers: undefined }).chains[0]!)).toEqual([]);
    const board = (providers?: unknown) =>
      parseRelayConfig(JSON.stringify({ version: 2, homeTask: "PLG-1", presets: { executor: "Dev", handoff: "Handoff" }, ...(providers === undefined ? {} : { providers }) }));
    const on = board();
    expect(on.status === "ok" && on.config.chains[0]!.providers).toEqual({});
    const off = board({ codex: false });
    expect(off.status === "ok" && disabledProviders(off.config.chains[0]!)).toEqual(["codex"]);
    const bad = board({ codex: "off" });
    expect(bad).toMatchObject({ status: "invalid", error: expect.stringContaining("providers.codex") });
    expect(board(["codex"]).status).toBe("invalid");
  });

  it("an off provider is out in the limit map over any refusal or probe, without a probe of its own", () => {
    const refusedLongAgo = run({ role: "executor", taskId: "t-X", provider: "codex", startedAt: iso(50 * MIN), endedAt: iso(49 * MIN), outcome: "failed", detail: "You've hit your usage limit" });
    const plain = providerLimits([refusedLongAgo], NOW);
    expect(plain.get("codex")?.state).toBe("probe");
    const limits = withDisabledProviders(plain, ["codex"], NOW);
    expect(limits.get("codex")).toMatchObject({ state: "out", disabled: true, why: "выключен в relay.json" });
    expect(withDisabledProviders(new Map(), ["Codex"], NOW).get("codex")).toMatchObject({ state: "out", disabled: true });
  });

  it("executor: a Codex preset goes to its fallback with the reason in the launch line; Claude's own preset is untouched", () => {
    const actions = decide(snap({ tasks: [task("DST-5"), task("PLG-6")] }));
    const by = Object.fromEntries(of(actions, "launchExecutor").map((a) => [a.taskId, a]));
    // DST's executor is on Codex: it goes to its own fallback, Claude.
    expect(by["t-DST-5"]).toMatchObject({ presetName: "Dst Claude", why: "«Dst Dev» пропущена: codex выключен в relay.json" });
    expect(by["t-PLG-6"]).toMatchObject({ presetName: "Dev", why: "заготовка проекта PLG" });
    // Claude out too: DST goes on to GLM; PLG's fallback is Codex — nothing left, it waits.
    const both = decide(snap({ tasks: [task("DST-5"), task("PLG-6")], taskRuns: new Map([["t-PLG-90", [claudeOut()]]]) }));
    const launched = of(both, "launchExecutor");
    expect(launched.map((a) => [a.taskId, a.presetName])).toEqual([["t-DST-5", "Dst GLM"]]);
    expect(holds(both).join("\n")).toContain("PLG-6 (исполнитель): ждёт");
  });

  it("executor's retry: the fallback on Codex is skipped, the retry stays off Codex", () => {
    const cfg = config();
    const limits = withDisabledProviders(new Map(), disabledProviders(cfg.chains[0]!), NOW);
    const ctx = { chain: cfg.chains[0]!, presets: PRESETS, limits, timeZone: "UTC" };
    expect(choosePreset({ role: "executor", prefix: "PLG", attempt: 2, previous: "Dev" }, ctx)).toMatchObject({ presetName: "Dev", why: "«Dev B» пропущена: codex выключен в relay.json" });
    // On: the retry goes to the fallback as before.
    const on = config({ providers: {} });
    expect(choosePreset({ role: "executor", prefix: "PLG", attempt: 2, previous: "Dev" }, { chain: on.chains[0]!, presets: PRESETS, limits: new Map(), timeZone: "UTC" })).toMatchObject({ presetName: "Dev B" });
  });

  it("a role with no preset of another provider waits (hold), and the feed says why", () => {
    const actions = decide(snap({ tasks: [task("SRC-7")] }));
    expect(of(actions, "launchExecutor")).toHaveLength(0);
    expect(holds(actions)).toEqual(["SRC-7 (исполнитель): ждёт — «Solo Codex»: codex выключен в relay.json, другой заготовки нет."]);
    // Switched back on: launched as usual.
    expect(of(decide(snap({ cfg: config({ providers: { codex: true } }), tasks: [task("SRC-7")] })), "launchExecutor")).toEqual([expect.objectContaining({ presetName: "Solo Codex" })]);
  });

  it("reviewer: another provider than the executor's, but among the on ones; none → the same provider", () => {
    // Executor on Claude: Codex would be the other provider — it is off, so Claude checks.
    const { by } = reviewersOf([inReview("PLG-5")]);
    expect(by["t-PLG-5"]).toMatchObject({ presetName: "Review Claude", why: "«Review Codex» пропущена: codex выключен в relay.json" });
    // With GLM on the list the check still goes to another provider than the executor's.
    const three = config({ projects: ["PLG"], executors: { PLG: { preset: "Dev", reviewPresets: ["Review Codex", "Review Claude", "Review GLM"] } } });
    expect(reviewersOf([inReview("PLG-5")], [], three).by["t-PLG-5"]).toMatchObject({ presetName: "Review GLM", why: "«Review Codex» пропущена: codex выключен в relay.json" });
    // A task done on Codex (before the switch): checked by Claude, another provider.
    expect(reviewersOf([inReview("PLG-5")], [], config(), "codex").by["t-PLG-5"]).toMatchObject({ presetName: "Review Claude" });
    // SRC's only reviewer is Codex: the check waits.
    const solo = reviewersOf([inReview("SRC-8")]);
    expect(solo.by["t-SRC-8"]).toBeUndefined();
    expect(holds(solo.actions).join("\n")).toContain("SRC-8 (проверка): ждёт — «Review Codex»: codex выключен в relay.json, другой заготовки нет");
  });

  it("costlyReview: all of `only` off → a costly task is checked by the usual list, not held; the hold of an ordinary one does not name the off ones", () => {
    const rule = { only: ["Review Codex"], projects: ["PLG"] };
    const cfg = config({ costlyReview: rule });
    const { by } = reviewersOf([inReview("PLG-5"), inReview("DST-6")], [], cfg);
    expect(by["t-PLG-5"]).toMatchObject({ presetName: "Review Claude", why: "«Review Codex» пропущена: codex выключен в relay.json" });
    expect(by["t-DST-6"]).toMatchObject({ presetName: "Review Claude", why: expect.stringContaining("обычная задача") });
    // Claude out: both wait — no Codex for the costly one, and the ordinary one is not told Codex is kept for costly tasks.
    const out = reviewersOf([inReview("PLG-5"), inReview("DST-6")], [claudeOut()], cfg);
    expect(Object.keys(out.by)).toEqual([]);
    const text = holds(out.actions).join("\n");
    expect(text).toContain("PLG-5 (проверка): ждёт");
    expect(text).toContain("DST-6 (проверка): ждёт");
    expect(text).not.toContain("только для дорогих");
    // Codex on: the rule works as before.
    const on = reviewersOf([inReview("PLG-5")], [], config({ costlyReview: rule, providers: {} }));
    expect(on.by["t-PLG-5"]).toMatchObject({ presetName: "Review Codex", why: expect.stringContaining("дорогая задача (проект PLG)") });
  });

  it("director: the fallback on Codex is never taken — Claude out → the other provider's preset or a hold", () => {
    const urgent = (comments: CommentView[]) => task("PLG-5", { status: "in_progress", labels: ["urgent"], comments });
    const raised = comment({ body: "Срочно: сайт отдаёт 502", createdAt: iso(3 * MIN), threadId: "exec", authorName: "agent (exec)" });
    const passUp = comment({ body: "К директору: срочно — нужен откат DNS", createdAt: iso(MIN), threadId: "prod", authorName: "agent (prod)" });
    const productRun = run({ role: "product", taskId: "t-PLG-5", reason: urgentRunReason("product", "PLG", "t-PLG-5"), presetName: "Product", startedAt: iso(2 * MIN), endedAt: iso(MIN), outcome: "reported" });
    const directorFailed = run({ role: "director", taskId: "t-PLG-5", reason: urgentRunReason("director", "PLG", "t-PLG-5"), presetName: "Director", startedAt: iso(50 * 1000), endedAt: iso(40 * 1000), outcome: "failed", detail: "process exited with code 1" });
    const launch = (runs: RelayRun[], cfg = config()) => {
      const actions = decide(snap({ cfg, tasks: [urgent([raised, passUp])], taskRuns: new Map([["t-PLG-5", runs], ["t-PLG-90", [claudeOut("t-PLG-90", 20 * 1000)]]].filter(([, r]) => (r as RelayRun[]).length > 0) as [string, RelayRun[]][]) }));
      return { actions, launched: of(actions, "launchUrgent") };
    };
    // Its retry after a failure would take directorFallback (Codex): it goes back to Claude... which is out here,
    // and nothing else is left — the director waits.
    const held = launch([productRun, directorFailed]);
    expect(held.launched).toHaveLength(0);
    expect(holds(held.actions).join("\n")).toContain("«Director B»: codex выключен в relay.json, другой заготовки нет");
    // A GLM fallback of the director's own: taken instead of Codex.
    const withGlm = config({ director: { preset: "Director", fallbackPreset: "Director B", directory: "/hq" } });
    const glmPresets = PRESETS.map((p) => (p.name === "Director" ? { ...p, fallbackPresetIds: ["p-dir-b", "p-dir-g"] } : p));
    const actions = decide(snap({ cfg: withGlm, presets: glmPresets, tasks: [urgent([raised, passUp])], taskRuns: new Map([["t-PLG-5", [productRun]], ["t-PLG-90", [claudeOut("t-PLG-90", 20 * 1000)]]]) }));
    expect(of(actions, "launchUrgent")).toEqual([expect.objectContaining({ stage: "director", presetName: "Director GLM", why: "продакт передал «К директору: срочно»; «Director» пропущена: у claude лимит провайдера (отказ в 09:59), снова пробую после 10:29" })]);
    // Claude free: the retry goes back to the Claude director instead of its Codex fallback.
    const ctx = { chain: config().chains[0]!, presets: PRESETS, limits: withDisabledProviders(new Map(), ["codex"], NOW), timeZone: "UTC" };
    expect(choosePreset({ role: "director", attempt: 2, previous: "Director" }, ctx)).toMatchObject({ presetName: "Director", why: "«Director B» пропущена: codex выключен в relay.json" });
  });

  it("product and handoff: their Codex fallbacks are skipped the same way", () => {
    const ctx = { chain: config().chains[0]!, presets: PRESETS, limits: withDisabledProviders(new Map(), ["codex"], NOW), timeZone: "UTC" };
    expect(choosePreset({ role: "product", prefix: "PLG", attempt: 2, previous: "Product" }, ctx)).toMatchObject({ presetName: "Product", why: "«Product B» пропущена: codex выключен в relay.json" });
    expect(choosePreset({ role: "handoff", attempt: 2, previous: "Handoff" }, ctx)).toMatchObject({ presetName: "Handoff", why: "«Handoff B» пропущена: codex выключен в relay.json" });
    // Claude out as well: nothing else — both wait.
    const both = withDisabledProviders(providerLimits([claudeOut()], NOW), ["codex"], NOW);
    expect(choosePreset({ role: "product", prefix: "PLG", attempt: 1 }, { ...ctx, limits: both })).toMatchObject({ hold: expect.stringContaining("другой заготовки нет") });
  });

  it("delegate's own quota fallback does not swap in a preset of an off provider (forkSkipProviders)", () => {
    const preset = (id: string, providerId: string, fallbackPresetIds: string[] = []) => ({ id, name: id, providerId, modelId: "m", fallbackPresetIds, quotaSourceId: null }) as unknown as Preset;
    const all = [preset("dev", "claude", ["dev-codex", "dev-glm"]), preset("dev-codex", "codex"), preset("dev-glm", "zai")];
    const get = (id: string) => all.find((p) => p.id === id);
    // ZeroSub: no Claude account left, Codex and GLM free.
    const roomOf = (providerId: string) => (providerId === "claude" ? [] : [{}]);
    expect(choosePresetByQuota(all[0]!, get, null, NOW, roomOf).preset.id).toBe("dev-codex");
    expect(choosePresetByQuota(all[0]!, get, null, NOW, roomOf, ["codex"]).preset.id).toBe("dev-glm");
    // Nothing on left: the primary runs, as before.
    expect(choosePresetByQuota(all[0]!, get, null, NOW, (p) => (p === "codex" ? [{}] : []), ["codex"]).preset.id).toBe("dev");
  });

  // The factory's board/relay.json, when the plugin sits in the factory (plugins/paseo-plugin-tasks*).
  const BOARD = join(__dirname, "../../../board/relay.json");
  it.skipIf(!existsSync(BOARD))("the board's relay.json: Codex off (owner 31.12) — DST's executor goes to its Claude fallback", () => {
    const parsed = parseRelayConfig(readFileSync(BOARD, "utf8"));
    if (parsed.status !== "ok") throw new Error(parsed.status === "invalid" ? parsed.error : "missing");
    const chain = parsed.config.chains[0]!;
    expect(disabledProviders(chain)).toEqual(["codex"]);
    // The live presets' names and providers (paseo-tasks preset list, 31.12).
    const live = [
      { id: "d", name: "Dostato · Разработчик", providerId: "codex", fallbackPresetIds: ["dc", "dg"] },
      { id: "dc", name: "Dostato · Разработчик (Claude)", providerId: "claude", fallbackPresetIds: [] },
      { id: "dg", name: "Dostato · Разработчик (GLM)", providerId: "zai", fallbackPresetIds: [] },
      { id: "rc", name: "Доска · Проверяющий (Codex)", providerId: "codex", fallbackPresetIds: [] },
      { id: "rl", name: "Доска · Проверяющий (Claude)", providerId: "claude", fallbackPresetIds: ["rc"] },
      { id: "dir", name: "Доска · Директор", providerId: "claude", fallbackPresetIds: ["dirc", "dirg"] },
      { id: "dirc", name: "Доска · Директор (Codex)", providerId: "codex", fallbackPresetIds: [] },
      { id: "dirg", name: "Доска · Директор (GLM)", providerId: "zai", fallbackPresetIds: [] },
    ] as PresetView[];
    const ctx = { chain, presets: live, limits: withDisabledProviders(new Map(), disabledProviders(chain), NOW), timeZone: "UTC" };
    expect(choosePreset({ role: "executor", prefix: "DST", attempt: 1 }, ctx)).toMatchObject({ presetName: "Dostato · Разработчик (Claude)", why: "«Dostato · Разработчик» пропущена: codex выключен в relay.json" });
    expect(choosePreset({ role: "reviewer", prefix: "PLG", attempt: 1, avoidProvider: "claude", costly: "проект PLG" }, ctx)).toMatchObject({ presetName: "Доска · Проверяющий (Claude)" });
    expect(choosePreset({ role: "director", attempt: 2, previous: "Доска · Директор" }, ctx)).toMatchObject({ presetName: "Доска · Директор" });
  });
});
