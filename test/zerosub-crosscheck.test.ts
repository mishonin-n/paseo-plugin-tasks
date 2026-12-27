import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { zerosubRoom } from "../server/zerosub-usage";

// PLG-80 review round 1: zerosubRoom must list exactly where ZeroSub's own chooseAccount puts a new
// agent. This compares the two on random states, against the ZeroSub installed on this machine
// ($PASEO_HOME/plugins/zerosub); without one it is skipped. When ZeroSub's routing changes, it fails.
function installedRouting(): string | null {
  const root = join(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"), "plugins", "zerosub");
  if (!existsSync(root)) return null;
  for (const dir of readdirSync(root)) {
    const file = join(root, dir, "node_modules", "@kapybara", "zerosub", "server", "routing.ts");
    if (existsSync(file)) return file;
  }
  return null;
}
const ROUTING = installedRouting();

let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const T = Date.parse("2026-12-27T07:30:00Z");
const iso = (ms: number) => new Date(T + ms).toISOString();

describe.skipIf(!ROUTING)("zerosubRoom against the installed ZeroSub's chooseAccount (PLG-80)", () => {
  it("lists the account ZeroSub picks, or nothing when it can only open on a limited one", async () => {
    const { chooseAccount, isUsable } = await import(/* @vite-ignore */ ROUTING!);
    let paidRuns = 0;
    let empty = 0;
    for (let i = 0; i < 5000; i++) {
      const accounts: any[] = [];
      const usage: any = {};
      const n = 1 + Math.floor(rnd() * 4);
      for (let k = 0; k < n; k++) {
        const api = rnd() < 0.4;
        const id = `claude-${k}`;
        accounts.push({
          id, family: "claude", label: id, kind: k === 0 ? "main" : "managed", auth: api ? "api" : "subscription",
          identity: api ? pick(["api|anthropic|h", "api|https://api.anthropic.com|h", "api|https://API.anthropic.com/|h", "api||h", "api|https://gw.example.com|h"]) : `u|${id}@x`,
          provider: api && rnd() < 0.1 ? "bedrock" : undefined,
          plan: api ? null : "max", signedIn: rnd() < 0.9, disabled: rnd() < 0.1,
          limitedUntil: rnd() < 0.4 ? iso(pick([-3600_000, 3600_000, 86400_000])) : null, limitKind: "window",
          quotaCeilings: rnd() < 0.2 ? { seven_day: pick([50, 80, 95]) } : undefined,
          modelLimits: rnd() < 0.15 ? { fable: { until: iso(pick([-60_000, 3600_000])) } } : {},
          createdAt: iso(-k * 1000),
        });
        if (!api && rnd() < 0.9) usage[id] = { fetchedAt: iso(-60_000), error: null, cached: false, resets: null, windows: [
          { id: "five_hour", label: "5-hour", usedPercent: pick([0, 40, 90, 100]), resetsAt: iso(pick([-60_000, 3600_000])) },
          { id: "seven_day", label: "Weekly", usedPercent: pick([10, 85, 100]), resetsAt: iso(86400_000) },
          { id: "weekly_fable", label: "Weekly · Fable", usedPercent: pick([0, 100]), resetsAt: iso(86400_000) },
        ] };
      }
      const prefs = { autoSwitch: rnd() < 0.8, balanceNewAgents: rnd() < 0.5, paidApiFallback: rnd() < 0.6, autoRedeem: false };
      const state: any = {
        version: 1, accounts, bindings: {}, sessions: {}, continuations: {},
        defaults: { claude: rnd() < 0.5 ? pick(accounts).id : null, codex: null, pi: null },
        nextAgent: rnd() < 0.15 ? { claude: { accountId: pick(accounts).id, until: iso(pick([-60_000, 600_000])) } } : {},
      };
      const model = pick([null, "claude-opus-5-5", "claude-fable-5-2"]);
      const decision = chooseAccount(state, {
        agentId: "new", family: "claude", reason: "create", now: T, autoSwitch: prefs.autoSwitch, balanceNewAgents: prefs.balanceNewAgents,
        portable: true, usageOf: (id: string) => usage[id] ?? null, paidFallback: prefs.paidApiFallback, paidApi: prefs.paidApiFallback,
        autoRedeem: false, allowNextPick: true, model, pendingOf: () => 0,
      });
      const room = zerosubRoom(state, usage, { values: prefs }, T, model)!.get("claude")!;
      const acc = decision?.account;
      const works = acc && isUsable(acc, T, model, usage[acc.id] ?? null);
      if (works) {
        expect(room.map((a) => a.label), JSON.stringify({ state, usage, prefs, model, chose: acc.id })).toContain(acc.label);
        const paid = acc.auth === "api" || acc.provider === "bedrock";
        expect(room.every((a) => a.paid === paid) || room.some((a) => a.label === acc.label && a.paid === paid)).toBe(true);
        if (room.every((a) => a.paid)) paidRuns++;
      } else {
        expect(room, JSON.stringify({ state, usage, prefs, model, chose: acc?.id })).toEqual([]);
        empty++;
      }
    }
    // Both kinds of outcome were met, so the comparison means something.
    expect(paidRuns).toBeGreaterThan(100);
    expect(empty).toBeGreaterThan(100);
  });
});
