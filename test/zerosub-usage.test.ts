import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { providerQuota } from "../server/provider-quota";
import { mergeUsage, readZerosubRoom, readZerosubUsage, zerosubRoom, zerosubUsageEntries } from "../server/zerosub-usage";

const NOW = Date.parse("2026-12-18T16:00:00Z");
const LATER = "2026-12-20T19:00:00.000Z";

const state = {
  version: 1,
  accounts: [
    { id: "claude-main", family: "claude", signedIn: true, disabled: false },
    { id: "claude-work", family: "claude", signedIn: true, disabled: false },
    { id: "claude-off", family: "claude", signedIn: true, disabled: true },
    { id: "codex-main", family: "codex", signedIn: true, disabled: false },
  ],
};
const usage = {
  "claude-main": { windows: [{ id: "seven_day", usedPercent: 100, resetsAt: LATER }, { id: "weekly_fable", usedPercent: 0, resetsAt: LATER }] },
  "claude-work": { windows: [{ id: "five_hour", usedPercent: 23, resetsAt: LATER }, { id: "weekly_fable", usedPercent: 100, resetsAt: LATER }] },
  "claude-off": { windows: [{ id: "five_hour", usedPercent: 0, resetsAt: LATER }] },
  "codex-main": { windows: [{ id: "primary", usedPercent: 100, resetsAt: LATER }] },
};

describe("ZeroSub usage", () => {
  it("counts every enabled ZeroSub account of a provider", () => {
    const entries = zerosubUsageEntries(state, usage)!;
    expect(entries.filter((e) => e.providerId === "claude")).toHaveLength(2);
    // One Claude account is out for the week, the other still has room.
    expect(providerQuota(entries, "claude", "claude-opus-5-5", NOW)).toBe("available");
    // The Fable window is full only on the account that has weekly room left.
    expect(providerQuota(entries, "claude", "claude-fable-5-2", NOW)).toBe("exhausted");
    expect(providerQuota(entries, "codex", "gpt", NOW)).toBe("exhausted");
  });

  it("replaces Paseo's entries for providers ZeroSub manages and keeps the rest", () => {
    const merged = mergeUsage(
      [
        { providerId: "claude", status: "available", windows: [{ id: "weekly", summary: true, remainingPct: 0, resetsAt: LATER }] },
        { providerId: "glm", status: "available", windows: [] },
      ],
      zerosubUsageEntries(state, usage),
    )!;
    expect(merged.filter((e) => e.providerId === "claude")).toHaveLength(2);
    expect(merged.some((e) => e.providerId === "glm")).toBe(true);
    expect(mergeUsage(null, null)).toBeNull();
  });

  it("ignores missing or unreadable ZeroSub files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerosub-test-"));
    try {
      expect(await readZerosubUsage(join(dir, "missing"))).toBeNull();
      await mkdir(join(dir, "zs"));
      await writeFile(join(dir, "zs", "state.json"), "{not json");
      await writeFile(join(dir, "zs", "usage.json"), "{}");
      expect(await readZerosubUsage(join(dir, "zs"))).toBeNull();
      expect(zerosubUsageEntries({ accounts: "nope" }, {})).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// PLG-80, the night of 27.12: both Claude subscriptions out for the week, two Claude API keys,
// Codex with room. The shape of ZeroSub 1.41's state.json, usage.json and preferences.json.
describe("ZeroSub room for a new agent (PLG-80)", () => {
  const T = Date.parse("2026-12-27T07:30:00Z");
  const night = {
    version: 1,
    accounts: [
      { id: "codex-main", family: "codex", label: "mishonin.n", auth: "subscription", identity: "chatgpt|x|mishonin.n@gmail.com", signedIn: true, disabled: false, limitedUntil: null },
      { id: "claude-main", family: "claude", label: "mishonin.n", auth: "subscription", signedIn: true, disabled: false, limitedUntil: "2026-12-27T19:00:00.000Z", limitKind: "budget" },
      { id: "claude-t", family: "claude", label: "mishonin.t", auth: "subscription", signedIn: true, disabled: false, limitedUntil: null },
      { id: "claude-n-api", family: "claude", label: "mishonin.n api", auth: "api", identity: "api|anthropic|44a55a6fc2cfc7e4", signedIn: true, disabled: false, limitedUntil: null },
      { id: "claude-t-api", family: "claude", label: "mishonin.t api", auth: "api", identity: "api|anthropic|59e951947552871e", signedIn: true, disabled: false, limitedUntil: null },
    ],
  };
  const nightUsage = {
    "codex-main": { windows: [{ id: "primary", usedPercent: 13, resetsAt: "2026-12-27T11:58:28.000Z" }, { id: "secondary", usedPercent: 18, resetsAt: "2027-01-03T01:20:57.000Z" }] },
    "claude-main": { windows: [{ id: "seven_day", usedPercent: 100, resetsAt: "2026-12-27T19:00:00.000Z" }] },
    // Not marked limited yet, but its weekly window is full.
    "claude-t": { windows: [{ id: "five_hour", usedPercent: 0, resetsAt: null }, { id: "seven_day", usedPercent: 100, resetsAt: "2026-12-28T03:00:00.000Z" }] },
  };
  const prefs = (paidApiFallback: boolean) => ({ version: 1, values: { autoSwitch: true, paidApiFallback } });

  it("every subscription out + paidApiFallback → the Claude API keys; Codex keeps its subscription", () => {
    const room = zerosubRoom(night, nightUsage, prefs(true), T)!;
    expect(room.get("claude")).toEqual([{ label: "mishonin.n api", paid: true }, { label: "mishonin.t api", paid: true }]);
    expect(room.get("codex")).toEqual([{ label: "mishonin.n", paid: false }]);
    // The usage list for presets' quota fallbacks counts the API keys as room too.
    expect(providerQuota(zerosubUsageEntries(night, nightUsage, prefs(true), T)!, "claude", "claude-opus-5-5", T)).toBe("available");
  });

  it("paidApiFallback off → nowhere to go for Claude; a subscription with room comes before any API key", () => {
    expect(zerosubRoom(night, nightUsage, prefs(false), T)!.get("claude")).toEqual([]);
    expect(providerQuota(zerosubUsageEntries(night, nightUsage, prefs(false), T)!, "claude", "claude-opus-5-5", T)).toBe("exhausted");
    // After mishonin.n's weekly reset (19:00) it has room again: the API keys are not offered.
    const after = Date.parse("2026-12-27T19:30:00Z");
    expect(zerosubRoom(night, nightUsage, prefs(true), after)!.get("claude")).toEqual([{ label: "mishonin.n", paid: false }]);
    // An API key ZeroSub marked limited is not room; a key to another endpoint never stands in.
    const marked = { ...night, accounts: night.accounts.map((a) => (a.id === "claude-n-api" ? { ...a, limitedUntil: "2026-12-27T08:00:00.000Z" } : a.id === "claude-t-api" ? { ...a, identity: "api|gateway.example.com|1" } : a)) };
    expect(zerosubRoom(marked, nightUsage, prefs(true), T)!.get("claude")).toEqual([]);
  });

  it("reads ZeroSub's files under PASEO_HOME; without them nothing is known", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-room-"));
    try {
      expect(await readZerosubRoom(T, join(home, "zerosub"))).toBeNull();
      await mkdir(join(home, "zerosub"));
      await mkdir(join(home, "plugin-settings", "zerosub"), { recursive: true });
      await writeFile(join(home, "zerosub", "state.json"), JSON.stringify(night));
      await writeFile(join(home, "zerosub", "usage.json"), JSON.stringify(nightUsage));
      await writeFile(join(home, "plugin-settings", "zerosub", "preferences.json"), JSON.stringify(prefs(true)));
      expect((await readZerosubRoom(T, join(home, "zerosub")))!.get("claude")!.map((a) => a.label)).toEqual(["mishonin.n api", "mishonin.t api"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
