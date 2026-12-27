// Fork: the relay event feed behind the board badge (PLG-83).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventTone, flattenPages, formatEventTime, nextCursor } from "../client/relay-feed-logic";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { relayEventsPage } from "../server/relay/feed";
import { createRelayState, type EventType } from "../server/relay/state";
import { openTasksDatabase } from "../server/sqlite";
import { relayEventsRpc } from "../shared/relay-contract";

describe("relay event feed for the board", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-relay-feed-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
  });

  afterEach(async () => {
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const add = (minutes: number, type: EventType, taskKey: string | null, text: string, chainId = "factory") =>
    createRelayState(store.db).addEvent({ at: ago(minutes), chainId, taskId: null, taskKey, type, text });

  it("pages newest first by the last row's cursor, rows of the same time by id", () => {
    for (let i = 0; i < 7; i++) add(10 + i, "launch", `PLG-${i}`, `запуск ${i}`);
    // Two rows of one millisecond: the cursor must not drop or repeat either.
    add(30, "verdict", "PLG-7", "a");
    add(30, "verdict", "PLG-8", "b");
    const seen: string[] = [];
    let before: { at: string; id: number } | undefined;
    for (let page = 0; page < 10; page++) {
      const result = relayEventsPage(store, { period: "24h", limit: 3, before: before ?? null }, now);
      seen.push(...result.events.map((e) => e.text));
      before = nextCursor(result);
      if (!before) break;
    }
    expect(seen).toEqual(["запуск 0", "запуск 1", "запуск 2", "запуск 3", "запуск 4", "запуск 5", "запуск 6", "b", "a"]);
  });

  it("the period, project and type filters; projects of the period for the filter", () => {
    add(30, "error", "PLG-1", "упало");
    add(90, "sleep", null, "сон");
    add(120, "launch", "aut-3", "запуск AUT");
    add(60 * 30, "launch", "OLD-1", "вчера");
    add(60 * 24 * 8, "launch", "PLG-2", "давно");

    expect(relayEventsPage(store, { period: "1h" }, now).events.map((e) => e.text)).toEqual(["упало"]);
    const day = relayEventsPage(store, { period: "24h" }, now);
    expect(day.events.map((e) => e.text)).toEqual(["упало", "сон", "запуск AUT"]);
    expect(day.projects).toEqual(["AUT", "PLG"]);
    expect(day.since).toBe(ago(60 * 24));
    expect(relayEventsPage(store, { period: "7d" }, now).projects).toEqual(["AUT", "OLD", "PLG"]);
    expect(relayEventsPage(store, { period: "7d", project: "aut" }, now).events.map((e) => e.text)).toEqual(["запуск AUT"]);
    expect(relayEventsPage(store, { period: "7d", type: "launch" }, now).events.map((e) => e.text)).toEqual(["запуск AUT", "вчера"]);
    // A chosen project with no events in a shorter period stays in the filter.
    expect(relayEventsPage(store, { period: "1h", project: "OLD" }, now).projects).toEqual(["OLD", "PLG"]);
  });

  it("the same rows as `paseo-tasks relay events` for the same period", async () => {
    await writeFile(join(tempDir, "relay.json"), JSON.stringify({ version: 2, id: "factory", mode: "live", homeTask: "PLG-1", presets: { executor: "Dev", reviewers: ["Review"], handoff: "Handoff" } }));
    const at = Date.now();
    const state = createRelayState(store.db);
    for (let i = 0; i < 5; i++) state.addEvent({ at: new Date(at - (i + 1) * 60_000).toISOString(), chainId: i % 2 ? "other" : "factory", taskId: null, taskKey: `PLG-${i}`, type: i === 2 ? "error" : "launch", text: `t${i}` });
    state.addEvent({ at: new Date(at - 2 * 86_400_000).toISOString(), chainId: "factory", taskId: null, taskKey: null, type: "sleep", text: "old" });
    const cli = JSON.parse((await runTasksCli(["relay", "events", "--since", "24h", "--json"], store, domain, {})).stdout) as { id: number }[];
    const rpc = relayEventsPage(store, { period: "24h", limit: 500 }, at);
    expect(rpc.events.map((e) => e.id)).toEqual(cli.map((e) => e.id));
    expect(rpc.events).toEqual(cli);
    expect(rpc.events).toHaveLength(5);
  });

  it("the RPC contract takes only known periods and types", () => {
    expect(relayEventsRpc.input.safeParse({ period: "24h", type: "duty", project: "PLG" }).success).toBe(true);
    expect(relayEventsRpc.input.safeParse({ period: "2h" }).success).toBe(false);
    expect(relayEventsRpc.input.safeParse({ period: "24h", type: "bogus" }).success).toBe(false);
  });
});

describe("relay feed helpers", () => {
  it("local time: today only the time, earlier the date", () => {
    const now = new Date(2026, 11, 27, 15, 0);
    expect(formatEventTime(new Date(2026, 11, 27, 9, 5).toISOString(), now)).toBe("09:05");
    expect(formatEventTime(new Date(2026, 11, 26, 23, 59).toISOString(), now)).toBe("26.12 23:59");
    expect(formatEventTime(new Date(2025, 0, 3, 7, 0).toISOString(), now)).toBe("03.01.25 07:00");
  });

  it("errors and sleep stand out", () => {
    expect(eventTone("error")).toBe("danger");
    expect(eventTone("sleep")).toBe("warning");
    expect(eventTone("launch")).toBe("normal");
  });

  it("pages refetched after new events do not show a row twice", () => {
    const row = (id: number) => ({ id, at: "", chainId: "c", taskId: null, taskKey: null, type: "launch" as const, text: "", actor: "", dryRun: false });
    expect(flattenPages([{ events: [row(5), row(4)] }, { events: [row(4), row(3)] }]).map((e) => e.id)).toEqual([5, 4, 3]);
    expect(nextCursor({ events: [row(2)], hasMore: false })).toBeUndefined();
  });
});
