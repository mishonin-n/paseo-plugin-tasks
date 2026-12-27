import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { ProviderUsageEntry, ProviderUsageWindow } from "./provider-quota";

// ZeroSub (npm:@kapybara/zerosub) signs in several Claude and Codex accounts.
// Paseo's own usage list only reports the account the CLI is signed in to, so
// ZeroSub's account registry and usage cache are read instead for the
// providers it manages. The files are ZeroSub's internal format: anything that
// does not parse is ignored and Paseo's list is used as before.

const ZEROSUB_DIR = "zerosub";
const STATE_FILE = "state.json";
const USAGE_FILE = "usage.json";

// ZeroSub window IDs that limit every model. Others named "weekly_<model>"
// limit one model and become Paseo-style "weekly_model_<model>" windows.
const SUMMARY_WINDOW_IDS = new Set(["five_hour", "seven_day", "primary", "secondary"]);
const MODEL_WINDOW_PREFIX = "weekly_";

const accountSchema = z
  .object({
    id: z.string(),
    family: z.string(),
    label: z.string().nullish(),
    auth: z.string().nullish(),
    provider: z.string().nullish(),
    identity: z.string().nullish(),
    signedIn: z.boolean().optional(),
    disabled: z.boolean().optional(),
    limitedUntil: z.string().nullish(),
  })
  .passthrough();

type Account = z.infer<typeof accountSchema>;

const prefsSchema = z.object({ values: z.object({ paidApiFallback: z.boolean().optional() }).passthrough() }).passthrough();

const stateSchema = z.object({ accounts: z.array(accountSchema) }).passthrough();

const usageWindowSchema = z
  .object({
    id: z.string(),
    usedPercent: z.number().nullish(),
    resetsAt: z.string().nullish(),
  })
  .passthrough();

const usageSchema = z.record(
  z.string(),
  z.object({ windows: z.array(usageWindowSchema).nullish() }).passthrough(),
);

function zerosubDir(): string {
  const configured = process.env.PASEO_HOME?.trim();
  return join(configured ? resolve(configured) : join(homedir(), ".paseo"), ZEROSUB_DIR);
}

function toWindow(window: z.infer<typeof usageWindowSchema>): ProviderUsageWindow {
  const summary = SUMMARY_WINDOW_IDS.has(window.id);
  const id =
    !summary && window.id.startsWith(MODEL_WINDOW_PREFIX)
      ? `weekly_model_${window.id.slice(MODEL_WINDOW_PREFIX.length)}`
      : window.id;
  return {
    id,
    summary,
    usedPct: window.usedPercent ?? null,
    remainingPct: typeof window.usedPercent === "number" ? Math.max(0, 100 - window.usedPercent) : null,
    resetsAt: window.resetsAt ?? null,
  };
}

// A paid API account ZeroSub puts agents on by itself once every subscription of the family is
// out, when its preference «Use paid API accounts when every subscription is out» (paidApiFallback)
// is on: a Claude key to Anthropic's own API, an AWS Bedrock or Azure OpenAI account (PLG-80).
// ZeroSub's own rule is routing.ts isPaidStandIn; a key to another endpoint is never a stand-in.
function isPaidStandIn(account: Account): boolean {
  if (account.provider === "bedrock" || account.provider === "azure") return true;
  const [kind, where] = (account.identity ?? "").split("|");
  return account.family === "claude" && account.auth === "api" && kind === "api" && where === "anthropic";
}

const isSubscription = (account: Account) => account.auth !== "api" && !isPaidStandIn(account);

function limitedNow(account: Account, now: number): boolean {
  const until = account.limitedUntil ? Date.parse(account.limitedUntil) : NaN;
  return Number.isFinite(until) && until > now;
}

// A summary window (5-hour, weekly) full and not reset yet.
function windowFull(window: z.infer<typeof usageWindowSchema>, now: number): boolean {
  if (!SUMMARY_WINDOW_IDS.has(window.id) || typeof window.usedPercent !== "number") return false;
  const resets = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (Number.isFinite(resets) && resets <= now) return false;
  return window.usedPercent >= 100;
}

// One entry per usable ZeroSub account, keyed by its family (claude, codex).
// An account without a usage reading is "unavailable": it does not count. A paid API account has no
// windows (billed per use): with `paidApiFallback` on it counts as room unless ZeroSub marked it
// limited, so a preset is not skipped for quota while ZeroSub would run it on the API (PLG-80).
export function zerosubUsageEntries(stateJson: unknown, usageJson: unknown, prefsJson: unknown = null, now = Date.now()): ProviderUsageEntry[] | null {
  const state = stateSchema.safeParse(stateJson);
  const usage = usageSchema.safeParse(usageJson);
  if (!state.success || !usage.success) return null;
  const paidFallback = paidApiFallbackOn(prefsJson);
  return state.data.accounts
    .filter((account) => account.signedIn !== false && account.disabled !== true)
    .map((account) => {
      if (paidFallback && isPaidStandIn(account)) {
        return { providerId: account.family, status: limitedNow(account, now) ? "unavailable" : "available", windows: [] };
      }
      const reading = usage.data[account.id];
      const windows = reading?.windows ?? [];
      return {
        providerId: account.family,
        status: windows.length > 0 ? "available" : "unavailable",
        windows: windows.map(toWindow),
      };
    });
}

function paidApiFallbackOn(prefsJson: unknown): boolean {
  const prefs = prefsSchema.safeParse(prefsJson);
  return prefs.success && prefs.data.values.paidApiFallback === true;
}

/** An account ZeroSub can start a new agent on now: its name, and whether it is billed per use. */
export interface ZerosubRoomAccount {
  label: string;
  paid: boolean;
}

/**
 * Per family (claude, codex): the accounts ZeroSub would start a new agent on now (PLG-80). Its own
 * rule (routing.ts mostAvailable): the subscription accounts that are signed in, enabled, not marked
 * limited and without a full 5-hour or weekly window; only when there is none, and paidApiFallback is
 * on, the paid API accounts that are not marked limited. An empty list: ZeroSub has nowhere to go.
 * A family ZeroSub does not manage is absent.
 */
export function zerosubRoom(stateJson: unknown, usageJson: unknown, prefsJson: unknown, now: number): Map<string, ZerosubRoomAccount[]> | null {
  const state = stateSchema.safeParse(stateJson);
  if (!state.success) return null;
  const usage = usageSchema.safeParse(usageJson);
  const readings = usage.success ? usage.data : {};
  const paidFallback = paidApiFallbackOn(prefsJson);
  const room = new Map<string, ZerosubRoomAccount[]>();
  const families = new Set(state.data.accounts.map((a) => a.family));
  for (const family of families) {
    const usable = state.data.accounts.filter((a) => a.family === family && a.signedIn !== false && a.disabled !== true && !limitedNow(a, now));
    const subscriptions = usable.filter((a) => isSubscription(a) && !(readings[a.id]?.windows ?? []).some((w) => windowFull(w, now)));
    const chosen = subscriptions.length > 0 ? subscriptions : paidFallback ? usable.filter(isPaidStandIn) : [];
    room.set(family, chosen.map((a) => ({ label: a.label ?? a.id, paid: !isSubscription(a) })));
  }
  return room;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

function prefsPath(dir: string): string {
  return join(dir, "..", "plugin-settings", "zerosub", "preferences.json");
}

export async function readZerosubUsage(dir = zerosubDir()): Promise<ProviderUsageEntry[] | null> {
  const [state, usage, prefs] = await Promise.all([readJson(join(dir, STATE_FILE)), readJson(join(dir, USAGE_FILE)), readJson(prefsPath(dir))]);
  if (state === null || usage === null) return null;
  return zerosubUsageEntries(state, usage, prefs);
}

/** zerosubRoom from ZeroSub's files; null when ZeroSub is not installed or its files do not parse. */
export async function readZerosubRoom(now: number, dir = zerosubDir()): Promise<Map<string, ZerosubRoomAccount[]> | null> {
  const [state, usage, prefs] = await Promise.all([readJson(join(dir, STATE_FILE)), readJson(join(dir, USAGE_FILE)), readJson(prefsPath(dir))]);
  if (state === null) return null;
  return zerosubRoom(state, usage, prefs, now);
}

// ZeroSub's accounts replace Paseo's entries for the providers it manages.
export function mergeUsage(
  paseo: readonly ProviderUsageEntry[] | null,
  zerosub: readonly ProviderUsageEntry[] | null,
): ProviderUsageEntry[] | null {
  if (!zerosub || zerosub.length === 0) return paseo ? [...paseo] : null;
  const managed = new Set(zerosub.map((entry) => entry.providerId));
  return [...(paseo ?? []).filter((entry) => !managed.has(entry.providerId)), ...zerosub];
}
