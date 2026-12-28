// Fork: wall time of a wait until a time (PLG-35, FORK.md) — the server's CLI and relay and the board's mark.

export function zoneParts(at: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** «10.01.2027 09:00» in the zone (company/comms.md: dates in full, time without a mark). */
export function formatWaitTime(at: number | string, timeZone: string): string {
  const p = zoneParts(typeof at === "string" ? Date.parse(at) : at, timeZone);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(p.day)}.${two(p.month)}.${p.year} ${two(p.hour)}:${two(p.minute)}`;
}
