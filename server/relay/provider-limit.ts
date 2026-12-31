// Memory of a provider's "usage limit" refusal (PLG-36). A refused launch says nothing about the
// task: the provider has no quota. For a short window fresh launches go to the next preset of
// another provider; after it one probe; a run that worked clears the memory. Derived from the
// runs in SQLite on every pass, so it survives a restart; the time in the refusal text is not
// trusted (Codex said «try again at 6:10 AM» and worked 45 minutes later).
import type { ZerosubRoomAccount } from "../zerosub-usage";
import type { RelayRun } from "./state";

export const PROVIDER_LIMIT_MINUTES = 30;
// A refusal comes within seconds; a run alive this long without a failure is a working one.
const PROBE_GRACE_MS = 2 * 60_000;
const MINUTE = 60_000;
// An older refusal is forgotten: the provider is chosen as usual, without a probe.
const FORGET_MS = 6 * 60 * MINUTE;
// While ZeroSub still has an account the provider can start on (another subscription, or a paid API
// account with paidApiFallback), a refusal does not close the provider for the window: ZeroSub has
// marked the refused account and the next agent goes elsewhere. So many refusals inside one window
// and the window holds as usual (PLG-80), so a wrong reading cannot start a stream of launches.
export const EARLY_PROBES = 3;

// Real texts (relay_runs, ZeroSub's README): Claude Code «You've hit your weekly limit · resets Dec 28,
// 8am», «You've hit your 5-hour limit · resets 3pm» («session limit» before 2.1.312), «You've hit your
// monthly spend limit · raise it at …», «You've reached your Fable 5.2 limit», «Claude AI usage limit
// reached|…»; Codex «You’ve hit your usage limit. Upgrade to Pro …» (PLG-80: «weekly» was missed).
const LIMIT_PATTERNS = [
  /usage limit/i,
  /(?:hit|reached) your (?:[\w.\- ]{1,40} )?limit/i,
  /\b(?:weekly|5-hour|five-hour|session|monthly spend|spend) limit\b/i,
  /limit (?:reached|exceeded)/i,
  /rate[ _-]?limit/i,
  /quota/i,
  /too many requests/i,
  /out of credits|insufficient (?:credits|balance)/i,
  // An API key whose credits ran out (Anthropic: «Your credit balance is too low to access the Anthropic
  // API»), Claude Code's «You're out of usage credits / extra usage» (PLG-80, review round 1: the API keys
  // run on the subscriptions' credits; when they end the relay goes to the next provider, not to sleep).
  /credit balance is too low/i,
  /out of (?:usage credits|extra usage)/i,
];

export function isProviderLimitError(text: string | null | undefined): boolean {
  return Boolean(text) && LIMIT_PATTERNS.some((pattern) => pattern.test(text!));
}

export const providerKey = (provider: string) => provider.toLowerCase().split("/")[0]!;

export interface ProviderLimit {
  provider: string;
  // The last refusal: when it came and on which run (the series key for the feed).
  refusedAt: number;
  runId: string;
  // "out": inside the window, or a probe is in flight; "probe": the window is over, one launch may try.
  state: "out" | "probe";
  until: number;
  why: string;
  // Out because ZeroSub has no free account of the provider, not (only) by a refusal (PLG-80).
  zerosub?: boolean;
  // Out because relay.json `providers` switches it off (PLG-266): no window, no probe.
  disabled?: boolean;
}

export const DISABLED_WHY = "выключен в relay.json";

// Providers switched off in relay.json `providers` (PLG-266, owner 31.12) stand in the map as out, over
// any refusal or probe: every role's choice passes their presets over the way it does a provider in its
// limit (choose.ts avoidLimited), and with no other provider's preset the launch waits.
export function withDisabledProviders(limits: Map<string, ProviderLimit>, disabled: readonly string[], now: number): Map<string, ProviderLimit> {
  for (const key of disabled) {
    const provider = providerKey(key);
    const known = limits.get(provider);
    limits.set(provider, { provider, refusedAt: known?.refusedAt ?? now, runId: known?.runId ?? "", state: "out", until: now, why: DISABLED_WHY, disabled: true });
  }
  return limits;
}

const failedAt = (run: RelayRun): number => Date.parse(run.endedAt ?? run.lastTurnAt ?? run.startedAt);

// A run refused by its provider: ended failed with a limit error, or still open with its turn failed so.
export function isLimitRefusal(run: RelayRun): boolean {
  if (run.endedAt) return run.outcome === "failed" && isProviderLimitError(run.lastError ?? run.detail);
  return run.lastTurn === "failed" && isProviderLimitError(run.lastError);
}

/** ZeroSub's free accounts per provider (zerosubRoom); null or absent: unknown, the relay's memory alone. */
export type AccountRoom = ReadonlyMap<string, readonly ZerosubRoomAccount[]> | null | undefined;

// A paid key names what is left of its credit when ZeroSub's fork estimates it (PLG-81).
export const roomNames = (accounts: readonly ZerosubRoomAccount[]) =>
  accounts.map((a) => `«${a.label}»${a.paid ? ` (платный API${creditNote(a)})` : ""}`).join(", ");

const creditNote = (a: ZerosubRoomAccount) =>
  !a.credit ? ""
  : a.credit.source === "expected" ? ", кредит истёк, новый не подтверждён"
  : a.credit.state === "unknown" || a.credit.remainingUsd === null ? ", остаток кредита не подтверждён"
  : `, остаток кредита ≈${usd(a.credit.remainingUsd)}`;

/** «$121.87», «$200»: whole dollars without cents. */
export const usd = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;

// Providers whose last refusal was not followed by a working run, from the relay's own runs.
// With `room`, a provider ZeroSub still has a free account for gets a probe at once (EARLY_PROBES).
export function providerLimits(runs: readonly RelayRun[], now: number, minutes = PROVIDER_LIMIT_MINUTES, room?: AccountRoom): Map<string, ProviderLimit> {
  const out = new Map<string, ProviderLimit>();
  const byProvider = new Map<string, RelayRun[]>();
  for (const run of runs) {
    if (!run.provider) continue;
    const key = providerKey(run.provider);
    byProvider.set(key, [...(byProvider.get(key) ?? []), run]);
  }
  for (const [provider, list] of byProvider) {
    const refusals = list.filter(isLimitRefusal);
    if (refusals.length === 0) continue;
    const last = refusals.reduce((a, b) => (failedAt(b) > failedAt(a) ? b : a));
    const refusedAt = failedAt(last);
    if (now - refusedAt > FORGET_MS) continue;
    const after = list.filter((r) => r.id !== last.id && !isLimitRefusal(r) && Date.parse(r.startedAt) > refusedAt);
    const worked = (r: RelayRun) =>
      r.endedAt !== null ? r.outcome !== "failed" || r.turns > 0 : r.lastTurn === "completed" || r.turns > 0 || now - Date.parse(r.startedAt) >= PROBE_GRACE_MS;
    if (after.some(worked)) continue;
    const until = refusedAt + minutes * MINUTE;
    const probing = after.some((r) => r.endedAt === null);
    const free = room?.get(provider) ?? [];
    const inWindow = refusals.filter((r) => now - failedAt(r) <= minutes * MINUTE).length;
    if (!probing && now < until && free.length > 0 && inWindow < EARLY_PROBES) {
      out.set(provider, { provider, refusedAt, runId: last.id, state: "probe", until, why: `в ZeroSub свободен ${roomNames(free)}` });
    } else if (now < until || probing) {
      out.set(provider, { provider, refusedAt, runId: last.id, state: "out", until, why: probing ? "проба идёт" : "окно" });
    } else {
      out.set(provider, { provider, refusedAt, runId: last.id, state: "probe", until, why: "окно прошло" });
    }
  }
  // ZeroSub knows every account of the provider is at its limit, signed out or disabled: a launch
  // would only be refused. Out until ZeroSub has an account again, no probe meanwhile.
  for (const [provider, free] of room ?? []) {
    if (free.length > 0) continue;
    const known = out.get(provider);
    out.set(provider, { provider, refusedAt: known?.refusedAt ?? now, runId: known?.runId ?? "", state: "out", until: known?.until ?? now, why: "в ZeroSub нет свободного аккаунта", zerosub: true });
  }
  return out;
}
