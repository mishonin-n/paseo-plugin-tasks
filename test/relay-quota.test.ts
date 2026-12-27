import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { choosePreset } from "../server/relay/choose";
import { roomNames } from "../server/relay/provider-limit";
import { buildQuotaSnapshot, quotaLine, quotaText, readQuotaFile, writeQuotaFile } from "../server/relay/quota";
import { readZerosubFiles, readZerosubRoom, zerosubAccounts, zerosubRoom } from "../server/zerosub-usage";

// PLG-81: one snapshot of every provider's quota; ZeroSub's API-key spend and credit in it and in the feed.

const NOW = Date.parse("2026-12-27T08:30:00Z");
const EVENING = "2026-12-27T19:00:00.000Z";
const NIGHT = "2026-12-28T03:00:00.000Z";

const state = {
  version: 1,
  accounts: [
    { id: "claude-main", family: "claude", label: "mishonin.n", kind: "main", signedIn: true, limitedUntil: EVENING, limitKind: "budget" },
    { id: "claude-t", family: "claude", label: "mishonin.t", kind: "managed", signedIn: true, limitedUntil: NIGHT, limitKind: "window" },
    { id: "claude-n-api", family: "claude", label: "mishonin.n api", kind: "managed", auth: "api", identity: "api|anthropic|abc", signedIn: true },
    { id: "claude-t-api", family: "claude", label: "mishonin.t api", kind: "managed", auth: "api", identity: "api|anthropic|def", signedIn: true },
    { id: "codex-main", family: "codex", label: "mishonin.n", kind: "main", signedIn: true },
  ],
};
const usage = {
  "claude-main": { windows: [{ id: "five_hour", usedPercent: 100, resetsAt: EVENING }, { id: "seven_day", usedPercent: 100, resetsAt: EVENING }] },
  "claude-t": { windows: [{ id: "seven_day", usedPercent: 100, resetsAt: NIGHT }] },
  "codex-main": { windows: [{ id: "primary", usedPercent: 32, resetsAt: EVENING }, { id: "secondary", usedPercent: 21, resetsAt: NIGHT }] },
};
const prefs = { values: { paidApiFallback: true } };
// As the owner's ZeroSub fork writes it (mishonin-n/zerosub, server/api-credits.ts).
const spend = {
  version: 1,
  updatedAt: "2026-12-27T08:29:00.000Z",
  accounts: {
    "claude-n-api": {
      label: "mishonin.n api",
      month: "2026-12",
      monthUsd: 116.4,
      monthComplete: true,
      uncounted: 0,
      countedAt: "2026-12-27T08:29:00.000Z",
      credit: { usd: 200, since: "2026-12-25T14:19:00Z", spentUsd: 78.13, remainingUsd: 121.87, ceilingUsd: null, complete: true, nextGrantAt: "2027-01-25T14:19:13.000Z", note: null },
    },
    "claude-t-api": { label: "mishonin.t api", month: "2026-12", monthUsd: 3.5, monthComplete: true, uncounted: 0, countedAt: null, credit: null },
  },
};
const glm = [
  { providerId: "glm", status: "available", windows: [{ id: "five_hour", usedPct: 28, summary: true, resetsAt: EVENING }, { id: "seven_day", usedPct: 11, summary: true }, { id: "mcp_monthly", usedPct: 3 }] },
  // Paseo's own Claude entry is ZeroSub's to tell: left out of the others.
  { providerId: "claude", status: "available", windows: [] },
];
const files = { dir: "/x", state, usage, prefs, spend, usageAt: "2026-12-27T08:25:00.000Z" };

describe("ZeroSub accounts for the quota snapshot", () => {
  it("shows every account with its mark, windows and an API key's spend", () => {
    const accounts = zerosubAccounts(state, usage, spend, NOW)!;
    expect(accounts.map((a) => [a.label, a.paid, a.limitedUntil])).toEqual([
      ["mishonin.n", false, EVENING],
      ["mishonin.t", false, NIGHT],
      ["mishonin.n api", true, null],
      ["mishonin.t api", true, null],
      ["mishonin.n", false, null],
    ]);
    expect(accounts[2]!.spend?.credit).toMatchObject({ remainingUsd: 121.87, usd: 200 });
    expect(accounts[3]!.spend).toMatchObject({ monthUsd: 3.5, credit: null });
    expect(accounts[4]!.windows.map((w) => [w.id, w.usedPct])).toEqual([["primary", 32], ["secondary", 21]]);
    // A mark that has lifted is not shown.
    expect(zerosubAccounts(state, usage, spend, Date.parse(EVENING) + 1)![0]!.limitedUntil).toBeNull();
  });

  it("works without the fork's api-spend.json, and gives up on a state it cannot read", () => {
    expect(zerosubAccounts(state, usage, null, NOW)![2]!.spend).toBeNull();
    expect(zerosubAccounts({ accounts: "nope" }, usage, spend, NOW)).toBeNull();
  });
});

describe("credit in the feed", () => {
  it("names what is left of a paid key's credit where the launch goes", () => {
    const room = zerosubRoom(state, usage, prefs, NOW, null, spend)!;
    expect(room.get("claude")!.map((a) => a.label)).toEqual(["mishonin.n api", "mishonin.t api"]);
    expect(roomNames(room.get("claude")!)).toBe("«mishonin.n api» (платный API, остаток кредита ≈$121.87), «mishonin.t api» (платный API)");
    // Without the spend file, as before PLG-81.
    expect(roomNames(zerosubRoom(state, usage, prefs, NOW)!.get("claude")!)).toBe("«mishonin.n api» (платный API), «mishonin.t api» (платный API)");
  });

  it("says it in the launch's reason when every subscription is out", () => {
    const presets = [{ id: "p1", name: "Фабрика · Разработчик", providerId: "claude", fallbackPresetIds: [] }];
    const chain = { id: "board", executors: { PLG: { preset: "Фабрика · Разработчик", fallbackPreset: null, reviewPresets: [] } } };
    const choice = choosePreset(
      { role: "executor", prefix: "PLG", attempt: 1 },
      { chain, presets, room: zerosubRoom(state, usage, prefs, NOW, null, spend) } as unknown as Parameters<typeof choosePreset>[1],
    );
    expect(typeof choice === "string" ? choice : choice.why).toContain("подписки claude в лимите — ZeroSub запустит на «mishonin.n api» (платный API, остаток кредита ≈$121.87)");
  });

  it("reads api-spend.json next to ZeroSub's state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerosub-spend-"));
    try {
      await mkdir(join(dir, "zerosub"));
      await mkdir(join(dir, "plugin-settings", "zerosub"), { recursive: true });
      await writeFile(join(dir, "zerosub", "state.json"), JSON.stringify(state));
      await writeFile(join(dir, "zerosub", "usage.json"), JSON.stringify(usage));
      await writeFile(join(dir, "zerosub", "api-spend.json"), JSON.stringify(spend));
      await writeFile(join(dir, "plugin-settings", "zerosub", "preferences.json"), JSON.stringify(prefs));
      const room = await readZerosubRoom(NOW, join(dir, "zerosub"));
      expect(room!.get("claude")![0]!.credit?.remainingUsd).toBe(121.87);
      const read = await readZerosubFiles(join(dir, "zerosub"));
      expect(read.usageAt).not.toBeNull();
      expect(read.spend).toEqual(spend);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("quota snapshot", () => {
  const snapshot = buildQuotaSnapshot({ now: NOW, zerosub: files, install: { version: "1.41.0", source: "git x @ feat/api-key-spend" }, others: glm });

  it("takes ZeroSub for the providers it manages and Paseo's list for the rest", () => {
    expect(snapshot.zerosub?.accounts).toHaveLength(5);
    expect(snapshot.zerosub?.room.claude?.map((a) => a.label)).toEqual(["mishonin.n api", "mishonin.t api"]);
    expect(snapshot.zerosub?.room.codex?.map((a) => a.label)).toEqual(["mishonin.n"]);
    expect(snapshot.zerosub).toMatchObject({ version: "1.41.0", paidApiFallback: true, usageAt: "2026-12-27T08:25:00.000Z" });
    expect(snapshot.others?.map((o) => o.providerId)).toEqual(["glm"]);
    expect(snapshot.othersAt).toBe(new Date(NOW).toISOString());
  });

  it("is one line for reports, in the board's time zone", () => {
    expect(quotaLine(snapshot, "Asia/Almaty")).toBe(
      "Квоты 13:30 Almaty: Claude — mishonin.n: лимит до 28.12 00:00; mishonin.t: лимит до 28.12 08:00; " +
        "mishonin.n api: остаток кредита ≈$121.87, новый 25.01 19:19; mishonin.t api: за месяц ≈$3.50, кредит не задан → новый агент: «mishonin.n api» / «mishonin.t api» | " +
        "Codex — mishonin.n: 5ч 32%, нед 21% → новый агент: «mishonin.n» | GLM — 5ч 28%, нед 11%",
    );
  });

  it("says what it could not read", () => {
    const bare = buildQuotaSnapshot({ now: NOW, zerosub: { ...files, state: null }, others: null });
    expect(bare.zerosub).toBeNull();
    expect(quotaLine(bare)).toBe("Квоты 08:30 UTC: ZeroSub не прочитан | другие провайдеры: нет данных эстафеты");
  });

  it("keeps the others' reading time when the CLI reuses the relay's file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-quota-"));
    try {
      await writeQuotaFile(dir, snapshot);
      const last = await readQuotaFile(dir);
      expect(last?.others).toEqual(snapshot.others);
      const later = buildQuotaSnapshot({ now: NOW + 600_000, zerosub: files, others: last!.others, othersAt: last!.othersAt });
      expect(later.othersAt).toBe(snapshot.othersAt);
      expect(quotaText(later, "UTC")).toContain("Другие провайдеры (список квот Paseo) — проход эстафеты 08:30");
      expect(JSON.parse(await readFile(join(dir, "quota.json"), "utf8")).version).toBe(1);
      expect(await readQuotaFile(join(dir, "missing"))).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
