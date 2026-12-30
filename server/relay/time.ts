import type { WorkHours } from "./config";

// This machine's zone (the company's — UTC+5 on the owner's machine; company/settings.md).
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** A name Intl knows as a time zone ("Asia/Almaty", "UTC"). */
export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

// The one zone of a chain (PLG-237): calendar days of the daily limits and keys, wall times in feed
// lines and waits. relay.json `timezone`, else the work hours' zone, else this machine's — never UTC
// by default, so `workHours: null` (round the clock) keeps days and times in the company's zone.
export function chainTimeZone(chain: { timezone?: string | null; workHours?: Pick<WorkHours, "timezone"> | null } | undefined): string {
  return chain?.timezone ?? chain?.workHours?.timezone ?? localTimeZone();
}

function parts(now: number, timeZone: string): Record<string, string> {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  return Object.fromEntries(formatter.formatToParts(new Date(now)).map((part) => [part.type, part.value]));
}

// Calendar day (YYYY-MM-DD) in the chain's time zone: daily limits reset here.
export function dayKey(at: number | string, timeZone = "UTC"): string {
  const p = parts(typeof at === "string" ? Date.parse(at) : at, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

// `timeZone`: the chain's zone, for work hours without a zone of their own.
export function inWorkHours(now: number, hours: WorkHours | null, timeZone = localTimeZone()): boolean {
  if (!hours) return true;
  const p = parts(now, hours.timezone ?? timeZone);
  const day = WEEKDAYS[p.weekday!] ?? 0;
  if (!hours.days.includes(day)) return false;
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  const toMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
  const from = toMinutes(hours.from);
  const to = toMinutes(hours.to);
  // A window like 22:00–06:00 wraps past midnight.
  return from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
}

// Wall clock HH:MM in the chain's time zone, for feed lines.
export function clock(at: number | string, timeZone = "UTC"): string {
  const p = parts(typeof at === "string" ? Date.parse(at) : at, timeZone);
  return `${p.hour}:${p.minute}`;
}

// When the next calendar day begins in the zone (its first minute): daily limits reset then.
// Found by search, not by adding the hours left, so a zone that moves its clocks is right too.
export function nextDayStart(now: number, timeZone = "UTC"): number {
  const today = dayKey(now, timeZone);
  let lo = now;
  let hi = now + 27 * 3600_000;
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (dayKey(mid, timeZone) === today) lo = mid;
    else hi = mid;
  }
  // The day begins on a whole minute b, lo < b <= hi < b + 1 min.
  return Math.floor(hi / 60_000) * 60_000;
}
