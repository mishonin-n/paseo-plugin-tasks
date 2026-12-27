import { describe, expect, it } from "vitest";
import { choosePresetByQuota, describeQuotaChoice, providerQuota, type ProviderUsageEntry } from "../server/provider-quota";
import type { Preset } from "../server/types";

const NOW = Date.parse("2026-12-18T16:00:00Z");
const LATER = "2026-12-18T19:00:00Z";
const EARLIER = "2026-12-18T15:00:00Z";

function account(providerId: string, windows: ProviderUsageEntry["windows"], status = "available"): ProviderUsageEntry {
  return { providerId, status, windows };
}
const full = { id: "five_hour", summary: true, remainingPct: 0, resetsAt: LATER };
const room = { id: "five_hour", summary: true, remainingPct: 80, resetsAt: LATER };

function preset(id: string, providerId: string, modelId: string, fallbackPresetIds: string[] = [], quotaSourceId: string | null = null): Preset {
  return {
    id, name: id, providerId, modelId, reasoningLevel: "high", serviceTier: null,
    permissionMode: "auto", environmentKind: "project-default", baseBranch: null, machineId: null,
    checkIn: null, fallbackPresetIds, quotaSourceId, instructions: "", builtin: false, createdAt: "",
  };
}

describe("providerQuota", () => {
  it("is exhausted only when every readable account has a full window", () => {
    expect(providerQuota([account("codex", [full])], "codex", "gpt", NOW)).toBe("exhausted");
    // Two Claude accounts (ZeroSub): one full, one with room.
    expect(providerQuota([account("claude", [full]), account("claude", [room])], "claude", "opus", NOW)).toBe("available");
    expect(providerQuota([account("claude", [full]), account("claude", [full])], "claude", "opus", NOW)).toBe("exhausted");
  });

  it("ignores accounts whose usage cannot be read and providers without a usage source", () => {
    expect(providerQuota([account("claude", [], "unavailable"), account("claude", [full])], "claude", "opus", NOW)).toBe("exhausted");
    expect(providerQuota([account("claude", [], "unavailable")], "claude", "opus", NOW)).toBe("unknown");
    expect(providerQuota([account("claude", [full])], "zai", "glm-5.4", NOW)).toBe("unknown");
  });

  it("counts a model's own window only for that model and ignores windows that already reset", () => {
    const fable = account("claude", [room, { id: "weekly_model_fable", remainingPct: 0, resetsAt: LATER }]);
    expect(providerQuota([fable], "claude", "claude-fable-5-2", NOW)).toBe("exhausted");
    expect(providerQuota([fable], "claude", "claude-opus-5-5", NOW)).toBe("available");
    expect(providerQuota([account("codex", [{ ...full, resetsAt: EARLIER }])], "codex", "gpt", NOW)).toBe("available");
  });
});

describe("choosePresetByQuota", () => {
  const codex = preset("dev-codex", "codex", "gpt", ["dev-claude", "dev-glm"]);
  const claude = preset("dev-claude", "claude", "claude-opus-5-5");
  const glm = preset("dev-glm", "zai", "glm-5.4");
  const all = new Map([codex, claude, glm].map((p) => [p.id, p]));
  const get = (id: string) => all.get(id);

  it("keeps the preset while its provider has room or usage is unknown", () => {
    expect(choosePresetByQuota(codex, get, [account("codex", [room])], NOW).preset.id).toBe("dev-codex");
    expect(choosePresetByQuota(codex, get, null, NOW).preset.id).toBe("dev-codex");
  });

  it("walks the fallback chain past exhausted providers", () => {
    const choice = choosePresetByQuota(codex, get, [account("codex", [full]), account("claude", [room])], NOW);
    expect(choice.preset.id).toBe("dev-claude");
    expect(choice.skipped.map((p) => p.id)).toEqual(["dev-codex"]);
    const toGlm = choosePresetByQuota(codex, get, [account("codex", [full]), account("claude", [full]), account("claude", [full])], NOW);
    expect(toGlm.preset.id).toBe("dev-glm");
  });

  it("reads a preset's quota from its named usage source", () => {
    const glmSourced = preset("dev-glm", "zai", "glm-5.4", [], "glm");
    const chain = preset("dev-codex", "codex", "gpt", ["dev-glm", "dev-claude"]);
    const lookup = new Map([chain, glmSourced, preset("dev-claude", "claude", "claude-opus-5-5")].map((p) => [p.id, p]));
    const usage = [account("codex", [full]), account("glm", [full]), account("claude", [room])];
    const choice = choosePresetByQuota(chain, (id) => lookup.get(id), usage, NOW);
    expect(choice.preset.id).toBe("dev-claude");
    expect(choice.skipped.map((p) => p.id)).toEqual(["dev-codex", "dev-glm"]);
  });

  it("runs the primary when the whole chain is out and skips deleted fallbacks", () => {
    const allOut = choosePresetByQuota(preset("a", "codex", "gpt", ["gone", "dev-claude"]), get, [account("codex", [full]), account("claude", [full])], NOW);
    expect(allOut.preset.id).toBe("a");
    expect(allOut.skipped).toEqual([]);
  });
  // PLG-80, design/adr/0001: a provider with room only on accounts billed per use comes after
  // every preset with room on a subscription, and runs when no other has room.
  it("a subscription before a paid API account, the paid one before nothing", () => {
    const claudeFirst = preset("dev-claude", "claude", "claude-opus-5-5", ["dev-codex", "dev-glm"]);
    const chain = new Map([claudeFirst, preset("dev-codex", "codex", "gpt"), glm].map((p) => [p.id, p]));
    const lookup = (id: string) => chain.get(id);
    const api = { providerId: "claude", status: "available", windows: [], paid: true };
    expect(providerQuota([account("claude", [full]), api], "claude", "opus", NOW)).toBe("paid");
    const toCodex = choosePresetByQuota(claudeFirst, lookup, [account("claude", [full]), api, account("codex", [room])], NOW);
    expect(toCodex.preset.id).toBe("dev-codex");
    expect(describeQuotaChoice(toCodex)).toBe(" · dev-claude (claude) only on a paid API account, used fallback");
    // ZeroSub's room decides where it manages the provider; GLM (no room, no usage) is unknown, so room.
    const roomOf = (provider: string) => (provider === "claude" ? [{ paid: true }] : provider === "codex" ? [] : undefined);
    expect(choosePresetByQuota(claudeFirst, lookup, null, NOW, roomOf).preset.id).toBe("dev-glm");
    const noGlm = preset("dev-claude", "claude", "claude-opus-5-5", ["dev-codex"]);
    const paidOnly = choosePresetByQuota(noGlm, lookup, null, NOW, roomOf);
    expect(paidOnly.preset.id).toBe("dev-claude");
    expect(paidOnly.skipped).toEqual([]);
  });
});
