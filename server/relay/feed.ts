// The event feed for the board (PLG-83): `tasks.relay_events` reads the same rows as
// `paseo-tasks relay events` (state.listEvents, every chain), one page at a time.
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { TasksApiStore } from "../domain";
import type { RelayFeedEvent, relayEventsRpc } from "../../shared/relay-contract";
import { createRelayState, type EventType, type RelayState } from "./state";

type FeedInput = RpcInput<typeof relayEventsRpc>;
type FeedOutput = RpcOutput<typeof relayEventsRpc>;

const PERIOD_MS: Record<FeedInput["period"], number> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000 };
export const FEED_PAGE = 50;

export function relayEventsPage(store: Pick<TasksApiStore, "db">, input: FeedInput, now: number = Date.now(), state?: RelayState): FeedOutput {
  const relay = state ?? createRelayState(store.db);
  const since = new Date(now - PERIOD_MS[input.period]).toISOString();
  const limit = input.limit ?? FEED_PAGE;
  // One row more than asked tells whether there is a next page.
  const rows = relay.listEvents({
    since,
    project: input.project ?? undefined,
    type: (input.type ?? undefined) as EventType | undefined,
    before: input.before ?? undefined,
    limit: limit + 1,
  });
  const projects = relay.listEventProjects(since);
  if (input.project && !projects.includes(input.project.toUpperCase())) projects.push(input.project.toUpperCase());
  return { events: rows.slice(0, limit) as RelayFeedEvent[], since, projects: projects.sort(), hasMore: rows.length > limit };
}
