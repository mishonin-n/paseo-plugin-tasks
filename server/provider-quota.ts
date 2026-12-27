import type { Preset } from "./types";

// One account's quota as Paseo's provider usage list reports it. A provider
// can appear several times: one entry per signed-in account (ZeroSub adds
// accounts this way). Providers without a usage source do not appear at all.
export interface ProviderUsageWindow {
  id?: string | null;
  remainingPct?: number | null;
  usedPct?: number | null;
  summary?: boolean | null;
  resetsAt?: string | null;
}

export interface ProviderUsageEntry {
  providerId: string;
  status: string;
  windows?: readonly ProviderUsageWindow[] | null;
  // Billed per use (a ZeroSub API account): room, but only after every subscription (PLG-80).
  paid?: boolean;
}

// "paid": the provider has room only on accounts billed per use (PLG-80).
export type ProviderQuota = "available" | "paid" | "exhausted" | "unknown";

/**
 * The accounts a provider can start a new agent on for a model (ZeroSub's zerosubRoom), each billed
 * per use or not; undefined for a provider it does not manage, whose usage list decides.
 */
export type RoomOf = (providerId: string, modelId: string) => readonly { paid: boolean }[] | undefined;

const MODEL_WINDOW_PREFIX = "weekly_model_";

// Counts a window when it limits every model (the summary 5-hour and weekly
// windows) or the preset's own model ("weekly_model_fable" for a Fable model).
function windowApplies(window: ProviderUsageWindow, modelId: string): boolean {
  if (window.summary) return true;
  const id = window.id ?? "";
  if (!id.startsWith(MODEL_WINDOW_PREFIX)) return false;
  const model = id.slice(MODEL_WINDOW_PREFIX.length).toLowerCase();
  return model.length > 0 && modelId.toLowerCase().includes(model);
}

function windowIsFull(window: ProviderUsageWindow, now: number): boolean {
  // A reading taken before its window reset says nothing about the new window.
  if (window.resetsAt) {
    const resetsAt = Date.parse(window.resetsAt);
    if (Number.isFinite(resetsAt) && resetsAt <= now) return false;
  }
  if (typeof window.remainingPct === "number") return window.remainingPct <= 0;
  if (typeof window.usedPct === "number") return window.usedPct >= 100;
  return false;
}

// `providerId` is a usage source ID: the provider's own ID for built-in sources
// (claude, codex), or a plugin's source (glm-usage reports "glm" for a Z.AI
// provider), which a preset names in quotaSourceId.
// A provider is exhausted when it has at least one readable account and every
// readable account has a full window that applies to the model. Accounts whose
// usage cannot be read (signed out, expired login) do not count either way.
export function providerQuota(
  usage: readonly ProviderUsageEntry[],
  providerId: string,
  modelId: string,
  now: number,
): ProviderQuota {
  const accounts = usage.filter(
    (entry) => entry.providerId === providerId && entry.status === "available",
  );
  if (accounts.length === 0) return "unknown";
  const withRoom = accounts.filter(
    (entry) => !(entry.windows ?? []).some((window) => windowApplies(window, modelId) && windowIsFull(window, now)),
  );
  if (withRoom.length === 0) return "exhausted";
  return withRoom.every((entry) => entry.paid === true) ? "paid" : "available";
}

// A preset's quota: ZeroSub's room when it manages the provider, else the usage list.
export function presetQuota(preset: Preset, usage: readonly ProviderUsageEntry[] | null, now: number, roomOf?: RoomOf | null): ProviderQuota {
  const source = preset.quotaSourceId ?? preset.providerId;
  const room = roomOf?.(source, preset.modelId);
  if (room) return room.length === 0 ? "exhausted" : room.every((account) => account.paid) ? "paid" : "available";
  return usage ? providerQuota(usage, source, preset.modelId, now) : "unknown";
}

export interface QuotaChoice {
  preset: Preset;
  /** Presets passed over because their provider was out of quota, in order. */
  skipped: Preset[];
  /** Of them, the ones passed over because their provider had room only on paid API accounts (PLG-80). */
  paid?: Preset[];
}

// Picks the first preset in [primary, ...primary's fallbacks] whose provider
// still has quota. Unknown quota counts as room. A provider with room only on
// accounts billed per use comes after every preset with room on a subscription
// (PLG-80, design/adr/0001): the first such preset runs when no other has room.
// When every preset is out, the primary runs anyway: its provider may recover
// or switch accounts itself.
export function choosePresetByQuota(
  primary: Preset,
  getPreset: (id: string) => Preset | undefined,
  usage: readonly ProviderUsageEntry[] | null,
  now: number,
  roomOf?: RoomOf | null,
): QuotaChoice {
  if ((!usage && !roomOf) || primary.fallbackPresetIds.length === 0) return { preset: primary, skipped: [] };
  const chain = [
    primary,
    ...primary.fallbackPresetIds
      .map(getPreset)
      .filter((preset): preset is Preset => preset !== undefined && preset.id !== primary.id),
  ];
  const quotas = chain.map((preset) => presetQuota(preset, usage, now, roomOf));
  const free = quotas.findIndex((quota) => quota === "available" || quota === "unknown");
  const index = free >= 0 ? free : quotas.indexOf("paid");
  if (index < 0) return { preset: primary, skipped: [] };
  const skipped = chain.slice(0, index);
  const paid = skipped.filter((_, i) => quotas[i] === "paid");
  return { preset: chain[index]!, skipped, ...(paid.length > 0 ? { paid } : {}) };
}

export function describeQuotaChoice(choice: QuotaChoice): string {
  if (choice.skipped.length === 0) return "";
  const paid = new Set((choice.paid ?? []).map((preset) => preset.id));
  const name = (preset: Preset) => `${preset.name} (${preset.providerId})`;
  const out = choice.skipped.filter((preset) => !paid.has(preset.id)).map(name);
  const onApi = choice.skipped.filter((preset) => paid.has(preset.id)).map(name);
  return [
    out.length > 0 ? ` · ${out.join(", ")} out of quota` : "",
    onApi.length > 0 ? ` · ${onApi.join(", ")} only on a paid API account` : "",
    ", used fallback",
  ].join("");
}
