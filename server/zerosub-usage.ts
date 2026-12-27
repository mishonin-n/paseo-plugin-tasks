import { readFile, stat } from "node:fs/promises";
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
// Written by the owner's ZeroSub fork (mishonin-n/zerosub, PLG-81): month spend and credit of the
// Claude accounts on an Anthropic API key. Absent with upstream ZeroSub: no spend is shown then.
const SPEND_FILE = "api-spend.json";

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
    plan: z.string().nullish(),
    kind: z.string().nullish(),
    signedIn: z.boolean().optional(),
    disabled: z.boolean().optional(),
    limitedUntil: z.string().nullish(),
    limitKind: z.string().nullish(),
    quotaCeilings: z.record(z.string(), z.number()).nullish(),
    modelLimits: z.record(z.string(), z.object({ until: z.string() }).passthrough()).nullish(),
  })
  .passthrough();

type Account = z.infer<typeof accountSchema>;

const prefsSchema = z
  .object({
    values: z
      .object({
        autoSwitch: z.boolean().optional(),
        balanceNewAgents: z.boolean().optional(),
        paidApiFallback: z.boolean().optional(),
        autoRedeem: z.boolean().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const stateSchema = z
  .object({
    accounts: z.array(accountSchema),
    defaults: z.record(z.string(), z.string().nullish()).nullish(),
    nextAgent: z.record(z.string(), z.object({ accountId: z.string(), until: z.string() }).passthrough().nullish()).nullish(),
  })
  .passthrough();

type State = z.infer<typeof stateSchema>;

const usageWindowSchema = z
  .object({
    id: z.string(),
    label: z.string().nullish(),
    usedPercent: z.number().nullish(),
    resetsAt: z.string().nullish(),
  })
  .passthrough();

const readingSchema = z
  .object({
    windows: z.array(usageWindowSchema).nullish(),
    resets: z.object({ available: z.number().nullish(), usableNow: z.boolean().nullish() }).passthrough().nullish(),
  })
  .passthrough();

type Reading = z.infer<typeof readingSchema>;

const usageSchema = z.record(z.string(), readingSchema);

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

// ── ZeroSub's own routing rules (@kapybara/zerosub 1.41.0, server/routing.ts, shared/model.ts) ──
// Copied by name, so a reader can hold them side by side; when ZeroSub changes them, these follow.

const CODEX_API_KEY_PLAN = "API key";
const ANTHROPIC_API = "https://api.anthropic.com";

const signedIn = (account: Account) => account.signedIn === true;

/** routing.ts isLimited: ZeroSub marked the account at a limit that has not lifted yet. */
function isLimited(account: Account, now: number): boolean {
  const until = account.limitedUntil ? Date.parse(account.limitedUntil) : NaN;
  return Number.isFinite(until) && until > now;
}

const tokens = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 0);

/** routing.ts scopeCoversModel: every word of a model limit's scope ("fable") is a word of the model. */
function scopeCoversModel(scope: string, model: string | null): boolean {
  if (!model || model.toLowerCase() === "default") return false;
  const wanted = tokens(scope);
  const have = new Set(tokens(model));
  return wanted.length > 0 && wanted.every((token) => have.has(token));
}

/** format.ts windowScope: "fable" for "Weekly · Fable", else the window's id. */
function windowScope(window: z.infer<typeof usageWindowSchema>): string {
  const named = (window.label ?? "").match(/^Weekly\s*·\s*(.+)$/i)?.[1]?.trim();
  return (named || window.id).toLowerCase();
}

/** routing.ts quotaCeilingHit with a model (or null: account-wide windows only): the user's own maximum reached. */
function quotaCeilingHit(account: Account, reading: Reading | undefined, now: number, model: string | null): boolean {
  const ceilings = account.quotaCeilings;
  if (!ceilings) return false;
  return (reading?.windows ?? []).some((window) => {
    const ceiling = ceilings[window.id];
    return (SUMMARY_WINDOW_IDS.has(window.id) || scopeCoversModel(windowScope(window), model)) &&
      typeof ceiling === "number" && typeof window.usedPercent === "number" && window.usedPercent >= ceiling &&
      (!window.resetsAt || Date.parse(window.resetsAt) > now);
  });
}

/** routing.ts isLimitedFor: marked limited, at a quota maximum, or at a limit of the model's own window. */
function isLimitedFor(account: Account, now: number, model: string | null, reading: Reading | undefined): boolean {
  if (isLimited(account, now) || quotaCeilingHit(account, reading, now, model)) return true;
  return Object.entries(account.modelLimits ?? {}).some(([scope, limit]) => Date.parse(limit.until) > now && scopeCoversModel(scope, model));
}

/** routing.ts isUsable. A full 5-hour or weekly window alone does not make an account unusable: it ranks last. */
const isUsable = (account: Account, now: number, model: string | null, reading: Reading | undefined) =>
  signedIn(account) && account.disabled !== true && !isLimitedFor(account, now, model, reading);

/** model.ts onCodexApiKey: a ChatGPT login signed in with an OpenAI API key. */
const onCodexApiKey = (account: Account) => account.family === "codex" && account.plan === CODEX_API_KEY_PLAN;

/** routing.ts isLastResort: an AWS Bedrock (Claude) or Azure OpenAI (Codex) account. */
const isLastResort = (account: Account) =>
  (account.family === "claude" && account.provider === "bedrock") || (account.family === "codex" && account.provider === "azure");

/** model.ts onAnthropicApi: no base URL, or Anthropic's own typed out. */
function onAnthropicApi(baseUrl: string): boolean {
  const url = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  return !url || url === ANTHROPIC_API;
}

/**
 * routing.ts keyOnAnthropicApi: the identity `api|<where>|<hash>` names Anthropic's own API, as
 * `anthropic` or (as earlier ZeroSub versions saved it) Anthropic's URL. Review round 1 of PLG-80:
 * the URL form was missed, and such a key was not seen as room.
 */
function keyOnAnthropicApi(account: Account): boolean {
  const [kind, where] = account.identity?.split("|") ?? [];
  return kind === "api" && where !== undefined && (where === "anthropic" || onAnthropicApi(where));
}

/** routing.ts isPaidStandIn: an account paidApiFallback lets ZeroSub move work onto by itself. */
const isPaidStandIn = (account: Account, paidApi: boolean) =>
  isLastResort(account) || (paidApi && account.family === "claude" && account.auth === "api" && keyOnAnthropicApi(account));

/** routing.ts canStandIn: usable and not billed per use. */
const canStandIn = (account: Account, now: number, model: string | null, reading: Reading | undefined) =>
  account.family !== "pi" && account.auth !== "api" && !onCodexApiKey(account) && isUsable(account, now, model, reading);

/** Billed per use: an API account, a ChatGPT login on an API key, Bedrock or Azure. */
const isPaid = (account: Account) => account.auth === "api" || onCodexApiKey(account) || isLastResort(account);

/** state.ts defaultAccount (not antigravity's own rule): the explicit default, else the CLI's login, else the first. */
function defaultAccount(state: State, family: string): Account | undefined {
  const chosen = state.accounts.find((a) => a.id === state.defaults?.[family]);
  if (chosen && chosen.family === family) return chosen;
  const accounts = state.accounts.filter((a) => a.family === family);
  return accounts.find((a) => a.kind === "main") ?? accounts[0];
}

// One entry per usable ZeroSub account, keyed by its family (claude, codex).
// An account without a usage reading is "unavailable": it does not count. A paid API account has no
// windows (billed per use): with `paidApiFallback` on it counts as room unless ZeroSub marked it
// limited, so a preset is not skipped for quota while ZeroSub would run it on the API (PLG-80).
// The delegate's fallback reads zerosubRoom first; these entries are for what ZeroSub does not manage.
export function zerosubUsageEntries(stateJson: unknown, usageJson: unknown, prefsJson: unknown = null, now = Date.now()): ProviderUsageEntry[] | null {
  const state = stateSchema.safeParse(stateJson);
  const usage = usageSchema.safeParse(usageJson);
  if (!state.success || !usage.success) return null;
  const paidFallback = readPrefs(prefsJson).paidApiFallback;
  return state.data.accounts
    .filter((account) => account.signedIn !== false && account.disabled !== true)
    .map((account) => {
      if (paidFallback && isPaidStandIn(account, paidFallback)) {
        return { providerId: account.family, status: isLimited(account, now) ? "unavailable" : "available", windows: [] };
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

/** ZeroSub's preferences with its defaults (shared/preferences.ts). */
export function readPrefs(prefsJson: unknown) {
  const prefs = prefsSchema.safeParse(prefsJson);
  const values = prefs.success ? prefs.data.values : {};
  return {
    autoSwitch: values.autoSwitch ?? true,
    balanceNewAgents: values.balanceNewAgents ?? false,
    paidApiFallback: values.paidApiFallback ?? false,
    autoRedeem: values.autoRedeem ?? false,
  };
}

/** An account ZeroSub can start a new agent on now: its name, and whether it is billed per use. */
export interface ZerosubRoomAccount {
  label: string;
  paid: boolean;
  /** A paid key's credit as ZeroSub estimates it (api-spend.json, PLG-81); absent when unknown. */
  credit?: ZerosubCredit | null;
}

/** What is left of an API key's credit, by ZeroSub's estimate (its fork's api-spend.json, PLG-81). */
export interface ZerosubCredit {
  usd: number;
  since: string;
  spentUsd: number | null;
  remainingUsd: number | null;
  ceilingUsd: number | null;
  /** When the next credit is expected (ZeroSub reads this one's expiry from the Claude Console); null when unknown. */
  nextGrantAt: string | null;
  /**
   * Where the balance comes from: the Console, written by hand, or `expected` — the last credit expired
   * and no source has shown the next yet (nothing counts as left). Files before the field: "written".
   */
  source: "console" | "written" | "expected";
  /**
   * available: there's a balance (an estimate spent to 0 included); empty: the Console confirmed none is
   * left (the key is no place for a new agent); unknown: nothing confirms either.
   */
  state: "available" | "empty" | "unknown";
  /** When the Console was last read, and why the last attempt failed. */
  readAt: string | null;
  consoleError: string | null;
}

/** One key account's spend as ZeroSub's fork writes it (api-spend.json). */
export interface ZerosubSpend {
  label: string;
  monthUsd: number | null;
  credit: ZerosubCredit | null;
  countedAt: string | null;
}

const creditSchema = z
  .object({
    usd: z.number(),
    since: z.string(),
    spentUsd: z.number().nullable(),
    remainingUsd: z.number().nullable(),
    ceilingUsd: z.number().nullable().default(null),
    nextGrantAt: z.string().nullish(),
    source: z.string().nullish(),
    state: z.string().nullish(),
    readAt: z.string().nullish(),
    consoleError: z.string().nullish(),
  })
  .passthrough();

const SOURCES = new Set(["console", "written", "expected"]);
const STATES = new Set(["available", "empty", "unknown"]);

const spendSchema = z
  .object({
    updatedAt: z.string().nullish(),
    accounts: z.record(
      z.string(),
      z
        .object({
          label: z.string(),
          monthUsd: z.number().nullable(),
          countedAt: z.string().nullish(),
          credit: creditSchema.nullable(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

/** api-spend.json by account id; empty when it is absent or does not parse. */
export function parseZerosubSpend(spendJson: unknown): Map<string, ZerosubSpend> {
  const parsed = spendSchema.safeParse(spendJson);
  const out = new Map<string, ZerosubSpend>();
  if (!parsed.success) return out;
  for (const [id, entry] of Object.entries(parsed.data.accounts)) {
    const c = entry.credit;
    // A file from before `state`: a balance is available, none is unknown. An unknown value: unknown.
    const state = c?.state == null ? (c?.remainingUsd != null ? "available" : "unknown") : STATES.has(c.state) ? c.state : "unknown";
    const credit: ZerosubCredit | null = c
      ? {
          usd: c.usd, since: c.since, spentUsd: c.spentUsd, remainingUsd: c.remainingUsd, ceilingUsd: c.ceilingUsd, nextGrantAt: c.nextGrantAt ?? null,
          source: (c.source && SOURCES.has(c.source) ? c.source : "written") as ZerosubCredit["source"],
          state: state as ZerosubCredit["state"],
          readAt: c.readAt ?? null,
          consoleError: c.consoleError ?? null,
        }
      : null;
    out.set(id, { label: entry.label, monthUsd: entry.monthUsd, credit, countedAt: entry.countedAt ?? null });
  }
  return out;
}

/** One ZeroSub account as the quota snapshot shows it (PLG-81). */
export interface ZerosubAccountView {
  id: string;
  family: string;
  label: string;
  /** Billed per use: an API key, Bedrock, Azure. */
  paid: boolean;
  signedIn: boolean;
  disabled: boolean;
  /** ZeroSub marked it at a limit that has not lifted yet. */
  limitedUntil: string | null;
  limitKind: string | null;
  windows: ProviderUsageWindow[];
  spend: ZerosubSpend | null;
}

/** Every ZeroSub account with its windows, mark and spend; null when state.json does not parse. */
export function zerosubAccounts(stateJson: unknown, usageJson: unknown, spendJson: unknown, now: number): ZerosubAccountView[] | null {
  const state = stateSchema.safeParse(stateJson);
  if (!state.success) return null;
  const usage = usageSchema.safeParse(usageJson);
  const readings: Record<string, Reading> = usage.success ? usage.data : {};
  const spend = parseZerosubSpend(spendJson);
  return state.data.accounts.map((account) => ({
    id: account.id,
    family: account.family,
    label: account.label ?? account.id,
    paid: isPaid(account),
    signedIn: account.signedIn !== false,
    disabled: account.disabled === true,
    limitedUntil: isLimited(account, now) ? account.limitedUntil ?? null : null,
    limitKind: isLimited(account, now) ? account.limitKind ?? null : null,
    windows: (readings[account.id]?.windows ?? []).map(toWindow),
    spend: spend.get(account.id) ?? null,
  }));
}

/**
 * Per family (claude, codex): the accounts ZeroSub may start a new agent on now (PLG-80), by its own
 * routing.ts chooseAccount for a new agent that names no account: the one-time "next new agent" pick
 * if it can take the agent; else, with balanceNewAgents, mostAvailable's candidates; else the default
 * account, and when it is limited, signed out or disabled (and autoSwitch lets it move),
 * mostAvailable's candidates without it. mostAvailable's candidates: the subscription accounts that
 * can stand in (signed in, enabled, not marked limited, under their quota maximums; a full window
 * alone only ranks an account last), and only when there is none, with paidApiFallback, the usable
 * paid stand-ins (a Claude key to Anthropic's API, Bedrock, Azure). With autoRedeem, a limited
 * subscription with a banked reset comes before a paid stand-in.
 *
 * Which one of the list ZeroSub takes depends on its ranking (room, pace, order); the list is exact,
 * the pick is not: an all-paid list means the agent runs on a paid account, an empty one that it runs
 * into a limit. `model` (the preset's model) adds the limits of that model's own window; null: only
 * account-wide ones. Not followed: an entry folder's own sign-ins (noneSignedIn) and Claude's Auto
 * mode on Bedrock. A family ZeroSub does not manage is absent.
 */
export function zerosubRoom(stateJson: unknown, usageJson: unknown, prefsJson: unknown, now: number, model: string | null = null, spendJson: unknown = null): Map<string, ZerosubRoomAccount[]> | null {
  const parsed = stateSchema.safeParse(stateJson);
  if (!parsed.success) return null;
  const state = parsed.data;
  const usage = usageSchema.safeParse(usageJson);
  const readings: Record<string, Reading> = usage.success ? usage.data : {};
  const prefs = readPrefs(prefsJson);
  const spend = parseZerosubSpend(spendJson);
  const room = new Map<string, ZerosubRoomAccount[]>();
  for (const family of new Set(state.accounts.map((a) => a.family))) {
    const chosen = newAgentAccounts(state, family, readings, prefs, now, model, spend);
    room.set(
      family,
      chosen.map((a) => {
        const credit = spend.get(a.id)?.credit;
        return { label: a.label ?? a.id, paid: isPaid(a), ...(credit ? { credit } : {}) };
      }),
    );
  }
  return room;
}

function newAgentAccounts(state: State, family: string, readings: Record<string, Reading>, prefs: ReturnType<typeof readPrefs>, now: number, model: string | null, spend: Map<string, ZerosubSpend> = new Map()): Account[] {
  const accounts = state.accounts.filter((a) => a.family === family);
  // PLG-81: a key the Console confirmed empty is no place for an agent, even before ZeroSub's own mark
  // reaches state.json (ZeroSub sets it aside on the same reading). An estimate spent to 0 still is.
  const emptyKey = (a: Account) => spend.get(a.id)?.credit?.state === "empty";
  const usable = (a: Account) => isUsable(a, now, model, readings[a.id]) && !emptyKey(a);
  const standIn = (a: Account) => isPaidStandIn(a, prefs.paidApiFallback);
  // routing.ts mostAvailable's candidates (the ranking aside).
  const candidates = (exclude?: string): Account[] => {
    const open = accounts.filter((a) => a.id !== exclude);
    const subscriptions = open.filter((a) => canStandIn(a, now, model, readings[a.id]));
    if (subscriptions.length > 0 || !prefs.paidApiFallback) return subscriptions;
    return open.filter((a) => standIn(a) && usable(a));
  };
  // routing.ts withBankedReset: with autoRedeem, a limited subscription whose banked reset it can spend now.
  const banked = (): Account | undefined =>
    !prefs.autoRedeem
      ? undefined
      : accounts.find((a) => {
          const reading = readings[a.id];
          return a.family !== "pi" && a.auth !== "api" && !onCodexApiKey(a) && !isLastResort(a) && signedIn(a) && a.disabled !== true &&
            a.limitKind === "window" && isLimited(a, now) && !quotaCeilingHit(a, reading, now, null) &&
            (reading?.resets?.available ?? 0) > 0 && reading?.resets?.usableNow === true;
        });
  const redeem = (list: Account[]): Account[] => (list.length > 0 && list.every(standIn) && banked() ? [banked()!] : list);

  // The one-time pick for the next new agent: taken when the account can take it.
  const pick = state.nextAgent?.[family];
  const picked = pick && Date.parse(pick.until) > now ? accounts.find((a) => a.id === pick.accountId) : undefined;
  if (picked && signedIn(picked) && picked.disabled !== true) {
    if (usable(picked)) return [picked];
    // Limited without autoSwitch: the agent opens on it all the same and meets the limit.
    if (!prefs.autoSwitch) return [];
  }
  if (prefs.balanceNewAgents && accounts.length > 1) {
    const ranked = redeem(candidates());
    if (ranked.length > 0) return ranked;
  }
  const preferred = defaultAccount(state, family);
  if (!preferred) return [];
  if (usable(preferred)) return [preferred];
  const limitedOnly = signedIn(preferred) && preferred.disabled !== true;
  if (limitedOnly && !prefs.autoSwitch) return [];
  const others = candidates(preferred.id);
  if (others.length > 0 && others.every(standIn)) {
    const reset = banked();
    // The default itself has the banked reset: the agent stays there and spends it.
    if (reset) return [reset];
  }
  return others;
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
  const [state, usage, prefs, spend] = await Promise.all([
    readJson(join(dir, STATE_FILE)),
    readJson(join(dir, USAGE_FILE)),
    readJson(prefsPath(dir)),
    readJson(join(dir, SPEND_FILE)),
  ]);
  if (state === null) return null;
  return zerosubRoom(state, usage, prefs, now, null, spend);
}

/** ZeroSub's files as they are now, for the quota snapshot (PLG-81); `state` null without ZeroSub. */
export interface ZerosubFiles {
  dir: string;
  state: unknown;
  usage: unknown;
  prefs: unknown;
  spend: unknown;
  /** When usage.json (ZeroSub's reading of the windows) was last written. */
  usageAt: string | null;
}

export async function readZerosubFiles(dir = zerosubDir()): Promise<ZerosubFiles> {
  const [state, usage, prefs, spend, usageAt] = await Promise.all([
    readJson(join(dir, STATE_FILE)),
    readJson(join(dir, USAGE_FILE)),
    readJson(prefsPath(dir)),
    readJson(join(dir, SPEND_FILE)),
    stat(join(dir, USAGE_FILE)).then((s) => s.mtime.toISOString(), () => null),
  ]);
  return { dir, state, usage, prefs, spend, usageAt };
}

/** ZeroSub's room for one provider and model (zerosubRoom); undefined: a provider ZeroSub does not manage. */
export type ZerosubRoomOf = (providerId: string, modelId: string | null) => ZerosubRoomAccount[] | undefined;

/** zerosubRoom per model from one reading of ZeroSub's files, for the delegate's quota fallback; null without ZeroSub. */
export async function readZerosubRoomOf(now: number, dir = zerosubDir()): Promise<ZerosubRoomOf | null> {
  const [state, usage, prefs, spend] = await Promise.all([
    readJson(join(dir, STATE_FILE)),
    readJson(join(dir, USAGE_FILE)),
    readJson(prefsPath(dir)),
    readJson(join(dir, SPEND_FILE)),
  ]);
  if (state === null || zerosubRoom(state, usage, prefs, now) === null) return null;
  // PLG-81: with the fork's api-spend.json, a key the Console shows empty is no room (a preset falls back).
  return (providerId, modelId) => zerosubRoom(state, usage, prefs, now, modelId, spend)!.get(providerId);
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
