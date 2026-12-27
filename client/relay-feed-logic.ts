// Pure helpers of the relay event feed (PLG-83), tested in test/relay-feed.test.ts.
import type { RelayFeedEvent } from "../shared/relay-contract";

export const PERIOD_LABELS = { "1h": "1 ч", "24h": "24 ч", "7d": "7 дней" } as const;

// The types the owner looks for first; the rest follow in the order of RELAY_EVENT_TYPES.
export const MAIN_TYPES = ["launch", "verdict", "error", "sleep", "choice", "notify", "duty"] as const;

export type EventTone = "danger" | "warning" | "normal";

export function eventTone(type: RelayFeedEvent["type"]): EventTone {
  if (type === "error") return "danger";
  if (type === "sleep") return "warning";
  return "normal";
}

const pad = (n: number) => String(n).padStart(2, "0");

// Local time of the device: «14:05» today, «26.12 14:05» this year, «26.12.25 14:05» before.
export function formatEventTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  if (sameDay) return time;
  const day = `${pad(at.getDate())}.${pad(at.getMonth() + 1)}`;
  return at.getFullYear() === now.getFullYear() ? `${day} ${time}` : `${day}.${String(at.getFullYear()).slice(2)} ${time}`;
}

// The cursor of the next page: the last (oldest) row of the page.
export function nextCursor(page: { events: RelayFeedEvent[]; hasMore: boolean }): { at: string; id: number } | undefined {
  const last = page.events[page.events.length - 1];
  return page.hasMore && last ? { at: last.at, id: last.id } : undefined;
}

// Pages refetched one after another may repeat a row when new events came in between.
export function flattenPages(pages: { events: RelayFeedEvent[] }[]): RelayFeedEvent[] {
  const seen = new Set<number>();
  const rows: RelayFeedEvent[] = [];
  for (const page of pages) {
    for (const event of page.events) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      rows.push(event);
    }
  }
  return rows;
}
