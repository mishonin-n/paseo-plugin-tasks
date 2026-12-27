// One snapshot of every provider's quota (PLG-81, design §19a). Nothing is counted here: ZeroSub is the
// one source for the providers it manages (Claude, Codex — its accounts, windows, marks, and with the
// owner's ZeroSub fork the API keys' spend and credit), and Paseo's usage list for the others (GLM by
// the glm-usage plugin). The relay writes it to quota.json on every pass (at least every 15 minutes);
// `paseo-tasks relay quota` reads ZeroSub afresh and the others from that file.
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ProviderUsageEntry, ProviderUsageWindow } from "../provider-quota";
import { readPrefs, zerosubAccounts, zerosubRoom, type ZerosubAccountView, type ZerosubFiles, type ZerosubRoomAccount } from "../zerosub-usage";
import { usd } from "./provider-limit";
import { clock } from "./time";

type PaseoApi = PluginHandlerContext["paseo"];

export const QUOTA_FILE = "quota.json";

export interface QuotaWindow {
  id: string;
  usedPct: number | null;
  resetsAt: string | null;
}

export interface QuotaOther {
  providerId: string;
  status: string;
  windows: QuotaWindow[];
}

export interface QuotaSnapshot {
  version: 1;
  at: string;
  zerosub: {
    /** Package version and install source, when found. */
    version: string | null;
    source: string | null;
    paidApiFallback: boolean;
    autoSwitch: boolean;
    /** When ZeroSub last wrote its window readings (usage.json). */
    usageAt: string | null;
    accounts: ZerosubAccountView[];
    /** Per family: the accounts ZeroSub would start a new agent on now (zerosubRoom); empty: none. */
    room: Record<string, ZerosubRoomAccount[]>;
  } | null;
  /** Providers outside ZeroSub, from Paseo's usage list; null: not read (only the relay reads it). */
  others: QuotaOther[] | null;
  othersAt: string | null;
}

// Paseo's usage list, as domain.ts reads it (the method is missing from the typings).
export async function readPaseoUsageList(paseo: PaseoApi): Promise<ProviderUsageEntry[] | null> {
  const providers = paseo.providers as unknown as { listUsage?: () => Promise<{ providers?: ProviderUsageEntry[] | null }> };
  if (typeof providers.listUsage !== "function") return null;
  try {
    return (await providers.listUsage()).providers ?? null;
  } catch {
    return null;
  }
}

function paseoHome(): string {
  const configured = process.env.PASEO_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".paseo");
}

/** ZeroSub's installed version and where it was installed from ($PASEO_HOME/plugins). */
export function zerosubInstall(home = paseoHome()): { version: string | null; source: string | null } {
  let source: string | null = null;
  try {
    const sources = JSON.parse(readFileSync(join(home, "plugins", "sources.json"), "utf8")) as Record<string, { kind?: string; remote?: string; ref?: string; registry?: { id?: string } }>;
    const entry = sources.zerosub;
    if (entry) source = entry.kind === "git" ? `git ${entry.remote ?? "?"}${entry.ref ? ` @ ${entry.ref}` : ""}` : `${entry.kind ?? "?"} ${entry.registry?.id ?? ""}`.trim();
  } catch {
    // No sources file: source unknown.
  }
  let version: string | null = null;
  try {
    const dir = join(home, "plugins", "zerosub");
    for (const install of readdirSync(dir)) {
      for (const pkg of [join(dir, install, "checkout", "package.json"), join(dir, install, "node_modules", "@kapybara", "zerosub", "package.json")]) {
        try {
          version = (JSON.parse(readFileSync(pkg, "utf8")) as { version?: string }).version ?? version;
        } catch {
          // Not this layout.
        }
      }
    }
  } catch {
    // ZeroSub not installed.
  }
  return { version, source };
}

const toWindow = (w: ProviderUsageWindow & { label?: string | null }): QuotaWindow => ({
  id: w.id ?? "?",
  usedPct: typeof w.usedPct === "number" ? w.usedPct : typeof w.remainingPct === "number" ? 100 - w.remainingPct : null,
  resetsAt: w.resetsAt ?? null,
});

export function buildQuotaSnapshot(input: {
  now: number;
  zerosub: ZerosubFiles | null;
  install?: { version: string | null; source: string | null };
  others: readonly ProviderUsageEntry[] | null;
  othersAt?: string | null;
}): QuotaSnapshot {
  const { now } = input;
  const files = input.zerosub;
  const accounts = files && files.state !== null ? zerosubAccounts(files.state, files.usage, files.spend, now) : null;
  const room = accounts && files ? zerosubRoom(files.state, files.usage, files.prefs, now, null, files.spend) : null;
  const managed = new Set((accounts ?? []).map((a) => a.family));
  const prefs = readPrefs(files?.prefs ?? null);
  return {
    version: 1,
    at: new Date(now).toISOString(),
    zerosub: accounts
      ? {
          version: input.install?.version ?? null,
          source: input.install?.source ?? null,
          paidApiFallback: prefs.paidApiFallback,
          autoSwitch: prefs.autoSwitch,
          usageAt: files?.usageAt ?? null,
          accounts,
          room: Object.fromEntries(room ?? []),
        }
      : null,
    others: input.others
      ? input.others
          .filter((entry) => !managed.has(entry.providerId))
          .map((entry) => ({ providerId: entry.providerId, status: entry.status, windows: (entry.windows ?? []).map(toWindow) }))
      : null,
    othersAt: input.others ? (input.othersAt ?? new Date(now).toISOString()) : null,
  };
}

// ── Text ────────────────────────────────────────────────────────────────────

const FAMILY: Record<string, string> = { claude: "Claude", codex: "Codex", glm: "GLM" };
const familyName = (id: string) => FAMILY[id] ?? id;

const WINDOW: Record<string, string> = { five_hour: "5ч", primary: "5ч", seven_day: "нед", secondary: "нед", weekly: "нед" };
function windowName(id: string): string | null {
  if (WINDOW[id]) return WINDOW[id]!;
  if (id.startsWith("weekly_model_")) return `нед·${id.slice("weekly_model_".length)}`;
  if (id === "mcp_monthly") return null; // GLM's MCP calls: not a coding quota.
  return id;
}

function windowsText(windows: readonly QuotaWindow[], now: number, tz: string): string {
  const parts = windows
    .map((w) => {
      const name = windowName(w.id);
      if (!name || w.usedPct === null) return null;
      const stale = w.resetsAt !== null && Date.parse(w.resetsAt) <= now;
      return stale ? `${name} сброшено` : `${name} ${Math.round(w.usedPct)}%${w.usedPct >= 100 && w.resetsAt ? ` до ${clock(w.resetsAt, tz)}` : ""}`;
    })
    .filter((p): p is string => p !== null);
  return parts.length ? parts.join(", ") : "нет данных";
}

// A Console reading older than this is named as old in the line.
const CONSOLE_STALE_MS = 2 * 60 * 60_000;

function accountText(a: ZerosubAccountView, now: number, tz: string): string {
  if (a.disabled) return `${a.label}: выключен`;
  if (!a.signedIn) return `${a.label}: не вошёл`;
  const limit = a.limitedUntil ? `лимит до ${dayClock(a.limitedUntil, now, tz)}` : null;
  if (a.paid) {
    const text = creditText(a, now, tz);
    return `${a.label}: ${[text, limit].filter(Boolean).join(", ")}`;
  }
  if (limit) return `${a.label}: ${limit}`;
  return `${a.label}: ${windowsText(a.windows.map(toWindow), now, tz)}`;
}

// A paid key's credit as ZeroSub's fork tells it: confirmed or not, from when, and what went wrong reading it.
function creditText(a: ZerosubAccountView, now: number, tz: string): string | null {
  const credit = a.spend?.credit;
  if (!credit) {
    if (a.limitedUntil) return null;
    if (a.spend?.monthUsd != null) return `за месяц ≈${usd(a.spend.monthUsd)}, кредит не задан`;
    return "платный API, оценки трат ещё нет";
  }
  const read = credit.readAt
    ? `Console ${dayClock(credit.readAt, now, tz)}${now - Date.parse(credit.readAt) > CONSOLE_STALE_MS ? ", давно" : ""}`
    : credit.source === "written" ? `записан ${dayClock(credit.since, now, tz)}` : null;
  const error = credit.consoleError ? `не прочитан: ${credit.consoleError}` : null;
  const how = [read, error].filter(Boolean).join("; ");
  const note = how ? ` (${how})` : "";
  const next = credit.nextGrantAt && Date.parse(credit.nextGrantAt) > now ? `, новый ожидается ${dayClock(credit.nextGrantAt, now, tz)}` : "";
  const ceiling = credit.ceilingUsd !== null ? `, потолок ${usd(credit.ceilingUsd)}` : "";
  if (credit.source === "expected") return `кредит истёк ${dayClock(credit.since, now, tz)}, новый не подтверждён${note}`;
  if (credit.state === "empty") return `кредита нет: ${usd(credit.usd)}${note}${next}`;
  if (credit.remainingUsd === null) return `остаток не подтверждён${note}`;
  const unconfirmed = credit.state === "unknown" ? ", не подтверждён" : "";
  return `остаток кредита ≈${usd(credit.remainingUsd)}${unconfirmed}${note}${ceiling}${next}`;
}

// «19:00», or «28.12 03:00» when it is not today in the time zone.
function dayClock(at: string, now: number, tz: string): string {
  const day = (ms: number) => new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "2-digit", month: "2-digit" }).format(ms);
  const ms = Date.parse(at);
  return day(ms) === day(now) ? clock(ms, tz) : `${day(ms)} ${clock(ms, tz)}`;
}

function roomText(room: readonly ZerosubRoomAccount[] | undefined): string {
  if (!room) return "";
  if (room.length === 0) return " → новый агент: нет места";
  return ` → новый агент: ${room.map((a) => `«${a.label}»`).join(" / ")}`;
}

function tzName(tz: string): string {
  return tz === "UTC" ? "UTC" : tz.split("/").pop()!.replace(/_/g, " ");
}

/** One line for reports: every provider, its accounts, and where a new agent goes. */
export function quotaLine(s: QuotaSnapshot, tz = "UTC"): string {
  const now = Date.parse(s.at);
  const parts: string[] = [];
  if (s.zerosub) {
    for (const family of [...new Set(s.zerosub.accounts.map((a) => a.family))]) {
      const accounts = s.zerosub.accounts.filter((a) => a.family === family);
      parts.push(`${familyName(family)} — ${accounts.map((a) => accountText(a, now, tz)).join("; ")}${roomText(s.zerosub.room[family])}`);
    }
  } else {
    parts.push("ZeroSub не прочитан");
  }
  if (s.others === null) parts.push("другие провайдеры: нет данных эстафеты");
  else for (const other of s.others) parts.push(`${familyName(other.providerId)} — ${other.status === "available" ? windowsText(other.windows, now, tz) : other.status}`);
  return `Квоты ${dayClock(s.at, now, tz)} ${tzName(tz)}: ${parts.join(" | ")}`;
}

/** Several lines: the line's parts, and where the numbers come from. */
export function quotaText(s: QuotaSnapshot, tz = "UTC"): string {
  const now = Date.parse(s.at);
  const lines = [quotaLine(s, tz).replace(/ \| /g, "\n  ").replace(": ", ":\n  ")];
  if (s.zerosub) {
    lines.push(
      `ZeroSub ${s.zerosub.version ?? "?"}${s.zerosub.source ? ` (${s.zerosub.source})` : ""}; платные API при исчерпанных подписках: ${s.zerosub.paidApiFallback ? "да" : "нет"}; окна прочитаны ${s.zerosub.usageAt ? dayClock(s.zerosub.usageAt, now, tz) : "?"}`,
    );
    if (s.zerosub.accounts.some((a) => a.paid && a.spend)) lines.push("Траты и кредит API — оценка ZeroSub по токенам сессий и прейскуранту Anthropic; точный остаток — Console → Billing.");
  }
  if (s.othersAt) lines.push(`Другие провайдеры (список квот Paseo) — проход эстафеты ${dayClock(s.othersAt, now, tz)}`);
  return lines.join("\n");
}

// ── File ────────────────────────────────────────────────────────────────────

export async function writeQuotaFile(dataDir: string, snapshot: QuotaSnapshot): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, QUOTA_FILE);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function readQuotaFile(dataDir: string): Promise<QuotaSnapshot | null> {
  try {
    const parsed = JSON.parse(await readFile(join(dataDir, QUOTA_FILE), "utf8")) as QuotaSnapshot;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}
