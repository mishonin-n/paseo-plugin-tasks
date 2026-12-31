// The one place that picks a preset for a relay launch (design/README.md §19a).
// Every launch — executor, its retry and resume, reviewer and its retry,
// handoff and its retry — asks here. Stage 1 reads the per-project presets of
// relay.json and the presets' own fallbacks; the role-preset step (PLG-19)
// replaces only this function with role → provider by quota.
import type { ChainConfig, ExecutorConfig } from "./config";
import type { PresetView } from "./model";
import { DISABLED_WHY, providerKey, roomNames, type AccountRoom, type ProviderLimit } from "./provider-limit";
import { clock, localTimeZone } from "./time";

export type LaunchRole = "executor" | "reviewer" | "handoff" | "product" | "director";

export interface PresetRequest {
  role: LaunchRole;
  // Project prefix of the task (executor, reviewer).
  prefix?: string;
  // 1 for a fresh launch, 2 for the retry after a failure.
  attempt: number;
  // Preset of the run being retried.
  previous?: string | null;
  // Reviewer: the executor's provider, checked by another one when possible.
  avoidProvider?: string | null;
  // Why the run being retried failed (its detail): a missing folder keeps the preset (PLG-68).
  previousError?: string | null;
  // Reviewer under relay.json costlyReview (PLG-231, review-cost.ts): why the task is costly, null —
  // an ordinary task (checked without the presets kept for costly ones); absent — no such rule.
  costly?: string | null;
}

export interface PresetChoice {
  presetName: string;
  providerId: string | null;
  // Why this preset: goes to the event feed with the launch (§19c).
  why: string;
  // The provider is tried again after its limit window (PLG-36): one probe per pass.
  probe?: string;
  // Not launched: the provider is out and the role has no preset of another one (PLG-80). The
  // launch waits for the window, the probe or a free ZeroSub account; the text says why.
  hold?: string;
}

export interface ChooseContext {
  chain: ChainConfig;
  presets: readonly PresetView[];
  // Providers that refused with "usage limit" lately (PLG-36, provider-limit.ts).
  limits?: ReadonlyMap<string, ProviderLimit>;
  // ZeroSub's free accounts per provider (PLG-80): names the paid API account a launch will run on.
  room?: AccountRoom;
  timeZone?: string;
}

export type PresetMiss = "no-project" | "no-reviewer" | "no-product" | "no-director";

export function choosePreset(request: PresetRequest, ctx: ChooseContext): PresetChoice | PresetMiss {
  const choice = chooseByConfig(request, ctx);
  if (typeof choice === "string") return choice;
  const avoided = !ctx.limits || ctx.limits.size === 0 ? choice : avoidLimited(choice, request, ctx);
  return avoided.hold ? avoided : onPaidApi(avoided, ctx);
}

// Every subscription of the provider is out and ZeroSub starts the agent on a paid API account
// (paidApiFallback): the launch says so in the feed (PLG-80). It stays on the provider: the API keys
// run on the credits Anthropic grants with the subscriptions, which the owner spends in full (PLG-81,
// design/adr/0001-zerosub-picks-the-account.md); when they run out the key's refusal is a provider
// limit (provider-limit.ts), and the role's next provider takes the launches.
function onPaidApi(choice: PresetChoice, ctx: ChooseContext): PresetChoice {
  const free = choice.providerId ? ctx.room?.get(providerOf(choice.providerId)) : undefined;
  if (!free || free.length === 0 || free.some((a) => !a.paid)) return choice;
  return { ...choice, why: `${choice.why}; подписки ${providerOf(choice.providerId!)} в лимите — ZeroSub запустит на ${roomNames(free)}` };
}

// The preset by relay.json alone, before the memory of provider refusals.
function chooseByConfig(request: PresetRequest, ctx: ChooseContext): PresetChoice | PresetMiss {
  const byName = (name: string) => ctx.presets.find((p) => p.name === name) ?? null;
  const pick = (presetName: string, why: string): PresetChoice => ({ presetName, providerId: byName(presetName)?.providerId ?? null, why });
  // Retry: the configured fallback, else the preset's own first quota fallback, else the same one.
  const retry = (base: string, fallback: string | null): PresetChoice => {
    if (fallback) return pick(fallback, "повтор: запасная заготовка из relay.json");
    const own = byName(base)?.fallbackPresetIds[0];
    const ownName = own ? ctx.presets.find((p) => p.id === own)?.name : undefined;
    return ownName ? pick(ownName, "повтор: первая запасная заготовки") : pick(base, "повтор: запасной нет, та же заготовка");
  };

  if (request.role === "handoff") {
    const { preset, fallbackPreset } = ctx.chain.handoff;
    return request.attempt > 1 ? retry(preset, fallbackPreset) : pick(preset, "заготовка передающего");
  }
  if (request.role === "product") {
    if (!ctx.chain.product) return "no-product";
    const { preset, fallbackPreset } = ctx.chain.product;
    return request.attempt > 1 ? retry(preset, fallbackPreset) : pick(preset, "заготовка продакта");
  }
  if (request.role === "director") {
    if (!ctx.chain.director) return "no-director";
    const { preset, fallbackPreset } = ctx.chain.director;
    return request.attempt > 1 ? retry(preset, fallbackPreset) : pick(preset, "заготовка директора");
  }
  const cfg = request.prefix ? ctx.chain.executors[request.prefix] ?? null : null;
  if (!cfg) return "no-project";
  if (request.role === "executor") {
    return request.attempt > 1 ? retry(cfg.preset, cfg.fallbackPreset) : pick(cfg.preset, `заготовка проекта ${request.prefix}`);
  }
  if (cfg.reviewPresets.length === 0) return "no-reviewer";
  const { list, note } = reviewList(cfg, request, ctx.chain);
  const because = (why: string) => (note ? `${note}; ${why}` : why);
  const name = pickReviewPreset(list, request.avoidProvider ?? null, byName);
  if (request.attempt > 1) {
    // The folder was not there: not the provider's fault, the check stays with the preset chosen for it.
    if (isPlaceError(request.previousError) && request.previous && cfg.reviewPresets.includes(request.previous)) {
      return pick(request.previous, because("повтор проверки: не было рабочего места, не сбой провайдера — та же заготовка"));
    }
    const next = nextReviewPreset(list, request.previous ?? null)!;
    return pick(next, because("повтор проверки: следующая заготовка из списка"));
  }
  const other = request.avoidProvider && byName(name)?.providerId.toLowerCase() !== providerOf(request.avoidProvider);
  return pick(name, because(other ? `другой провайдер, чем у исполнителя (${request.avoidProvider})` : "первая из списка проверяющих"));
}

// The review presets for the task (PLG-231): a costly task keeps the whole list, an ordinary one goes
// without the presets of costlyReview.only — unless nothing else is left. `note` starts the feed's why.
export function reviewList(cfg: Pick<ExecutorConfig, "reviewPresets">, request: Pick<PresetRequest, "costly">, chain: Pick<ChainConfig, "costlyReview">): { list: string[]; note: string | null; without: string[] } {
  const all = [...cfg.reviewPresets];
  const rule = chain.costlyReview;
  if (!rule || request.costly === undefined) return { list: all, note: null, without: [] };
  if (request.costly !== null) return { list: all, note: `дорогая задача (${request.costly})`, without: [] };
  const without = all.filter((name) => rule.only.includes(name));
  const kept = all.filter((name) => !rule.only.includes(name));
  const names = without.map((name) => `«${name}»`).join(", ");
  if (without.length === 0) return { list: all, note: null, without: [] };
  if (kept.length === 0) return { list: all, note: `обычная задача, но других проверяющих, кроме ${names}, у проекта нет`, without: [] };
  return { list: kept, note: `обычная задача — ${names} только для дорогих (PLG-231)`, without };
}

const providerOf = providerKey;

// A launch that failed because the folder is not there (a worktree removed after the report):
// not the provider's fault, so a retry keeps the preset the relay chose (PLG-68). A missing
// provider binary (spawn … ENOENT) is not this.
export function isPlaceError(detail: string | null | undefined): boolean {
  return Boolean(detail) && /Working directory does not exist|is not a directory/i.test(detail!);
}

// A provider that refused with "usage limit" is not tried on the next task (PLG-36): inside its
// window the launch goes to the first other preset of the role whose provider is not out.
function avoidLimited(choice: PresetChoice, request: PresetRequest, ctx: ChooseContext): PresetChoice {
  const limits = ctx.limits!;
  const byName = (name: string) => ctx.presets.find((p) => p.name === name) ?? null;
  const limitOf = (name: string) => {
    const provider = byName(name)?.providerId;
    return provider ? limits.get(providerOf(provider)) ?? null : null;
  };
  const limit = limitOf(choice.presetName);
  if (!limit) return choice;
  const at = (ms: number) => clock(ms, ctx.timeZone ?? localTimeZone());
  if (limit.state === "probe") {
    const zerosub = limit.why.startsWith("в ZeroSub") ? `: ${limit.why}` : "";
    return { ...choice, probe: limit.provider, why: `${choice.why}; проба ${limit.provider} после лимита провайдера (отказ в ${at(limit.refusedAt)})${zerosub}` };
  }
  const reason = limit.disabled
    ? `${limit.provider} ${DISABLED_WHY}`
    : limit.zerosub
    ? `у ${limit.provider} в ZeroSub нет свободного аккаунта, жду его`
    : `у ${limit.provider} лимит провайдера (отказ в ${at(limit.refusedAt)}), ${limit.why === "проба идёт" ? "идёт проба" : `снова пробую после ${at(limit.until)}`}`;
  const pool = candidates(request, ctx).filter((name) => name !== choice.presetName && byName(name) && limitOf(name)?.state !== "out");
  // A reviewer still prefers a provider other than the executor's.
  const avoid = request.role === "reviewer" && request.avoidProvider ? providerOf(request.avoidProvider) : null;
  const other = pool.find((name) => !avoid || providerOf(byName(name)!.providerId) !== avoid) ?? pool[0];
  // No preset of another provider: launching would only be refused again, and a refusal is no
  // failure of the task (PLG-80), so nothing else would stop a stream of launches. Wait instead.
  // An ordinary task does not go to the presets kept for costly ones (PLG-231): it waits as well.
  const kept = request.role === "reviewer" ? reviewKept(request, ctx) : [];
  const none = kept.length > 0 ? `другой заготовки нет (${kept.map((name) => `«${name}»`).join(", ")} — только для дорогих задач)` : "другой заготовки нет";
  if (!other) return { ...choice, why: `${choice.why}; ${reason}, ${none}`, hold: `${reason}, ${none}` };
  const next = limitOf(other);
  return {
    presetName: other,
    providerId: byName(other)?.providerId ?? null,
    why: `«${choice.presetName}» пропущена: ${reason}`,
    ...(next?.state === "probe" ? { probe: next.provider } : {}),
  };
}

// Presets of the role in order of preference: the configured ones, then the preset's own fallbacks.
function candidates(request: PresetRequest, ctx: ChooseContext): string[] {
  const ownFallbacks = (name: string | null) => {
    const preset = name ? ctx.presets.find((p) => p.name === name) : undefined;
    return (preset?.fallbackPresetIds ?? []).map((id) => ctx.presets.find((p) => p.id === id)?.name).filter((n): n is string => Boolean(n));
  };
  const chainOf = (preset: string, fallback: string | null) => [preset, ...(fallback ? [fallback] : []), ...ownFallbacks(preset), ...ownFallbacks(fallback)];
  let list: string[];
  if (request.role === "handoff") list = chainOf(ctx.chain.handoff.preset, ctx.chain.handoff.fallbackPreset);
  else if (request.role === "product") list = ctx.chain.product ? chainOf(ctx.chain.product.preset, ctx.chain.product.fallbackPreset) : [];
  else if (request.role === "director") list = ctx.chain.director ? chainOf(ctx.chain.director.preset, ctx.chain.director.fallbackPreset) : [];
  else {
    const cfg = request.prefix ? ctx.chain.executors[request.prefix] : undefined;
    if (!cfg) return [];
    list = request.role === "executor" ? chainOf(cfg.preset, cfg.fallbackPreset) : reviewList(cfg, request, ctx.chain).list;
  }
  return [...new Set(list)];
}

// The presets an ordinary task's check went without (costlyReview.only), for the hold's text; those of a
// provider switched off in relay.json (PLG-266) would not run for a costly task either, so they are not named.
function reviewKept(request: PresetRequest, ctx: ChooseContext): string[] {
  const cfg = request.prefix ? ctx.chain.executors[request.prefix] : undefined;
  const off = (name: string) => {
    const provider = ctx.presets.find((p) => p.name === name)?.providerId;
    return provider ? ctx.limits?.get(providerOf(provider))?.disabled === true : false;
  };
  return cfg ? reviewList(cfg, request, ctx.chain).without.filter((name) => !off(name)) : [];
}

export function nextReviewPreset(list: readonly string[], current: string | null): string | null {
  if (list.length === 0) return null;
  const index = current ? list.indexOf(current) : -1;
  return list[(index + 1) % list.length] ?? null;
}

// First review preset whose provider differs from the executor's: Codex checks Claude and back.
export function pickReviewPreset(
  list: readonly string[],
  executorProvider: string | null,
  presetFor: (name: string) => { providerId: string } | null,
): string {
  if (executorProvider) {
    const other = list.find((name) => {
      const preset = presetFor(name);
      return preset && preset.providerId.toLowerCase() !== providerOf(executorProvider);
    });
    if (other) return other;
  }
  return list[0]!;
}
