// Fork: relay pause / status RPCs for the board button (FORK.md, design §4.1).
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// «Устройства и браузеры» (PLG-199): the shared resources of agents from the lease base of `agent-lease`
// (~/.local/state/agent-leases/leases.db, PLG-197) — who holds each one (task and agent), how long is left, the queue.
export const deviceLeaseSchema = z.object({
  leaseId: z.number().int(),
  // The task key of the holder (PASEO_TASK_KEY), «владелец» or «агент без задачи».
  holderKey: z.string(),
  agentId: z.string(),
  role: z.string(),
  label: z.string(),
  // Active: when it was taken; queued: when it stood in the queue (ISO).
  since: z.string(),
  expiresAt: z.string().nullable(),
  leftSec: z.number().nullable(),
  // Place in the queue from 1; null for a holder.
  position: z.number().int().nullable(),
});

export const deviceSchema = z.object({
  resource: z.string(),
  type: z.string(),
  // The resource in words: «телефон», «эмулятор», «браузер».
  noun: z.string(),
  // How many leases at once; 0 — no limit.
  parallel: z.number().int(),
  holders: z.array(deviceLeaseSchema),
  queue: z.array(deviceLeaseSchema),
});

export type DeviceLease = z.infer<typeof deviceLeaseSchema>;
export type Device = z.infer<typeof deviceSchema>;

export const queueWaitSchema = z.object({
  key: z.string(),
  kind: z.enum(["executor", "reviewer"]),
  reason: z.string(),
  queued: z.boolean(),
});

export type QueueWait = z.infer<typeof queueWaitSchema>;

export const relayStatusSchema = z.object({
  state: z.enum(["off", "error", "running", "paused", "asleep", "no-quota"]),
  label: z.string(),
  paused: z.boolean(),
  working: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  pausedAt: z.string().nullable(),
  pausedBy: z.string().nullable(),
  // Where the pause comes from: the button/CLI (database) or relay.json.
  source: z.enum(["button", "file"]).nullable(),
  detail: z.string().nullable(),
  // Time of the last relay pass the counts come from.
  at: z.string().nullable(),
  // «Устройства и браузеры» (PLG-199); null — no lease base on this machine.
  devices: z.array(deviceSchema).nullable().optional(),
  // Why each task waits (PLG-101), from the last pass: queued — in the queue and not started (the shared
  // folder and who works there, the project's or the board's limit, the provider…); not queued — Todo the
  // queue does not take now (another task, a time, the day's limit of the task, a question).
  waits: z.array(queueWaitSchema).optional(),
});

export type RelayStatus = z.infer<typeof relayStatusSchema>;

export const relayStatusRpc = defineRpc({
  name: "tasks.relay_status",
  input: z.object({}).strict(),
  output: relayStatusSchema,
});

export const relaySetPausedRpc = defineRpc({
  name: "tasks.relay_set_paused",
  input: z.object({ paused: z.boolean() }).strict(),
  output: relayStatusSchema,
});

// Gear on the relay badge (PLG-190): the server opens relay.json in the system's default editor
// (the daemon runs on the owner's desktop); the answer is the file it opened.
export const relayOpenConfigRpc = defineRpc({
  name: "tasks.relay_open_config",
  input: z.object({}).strict(),
  output: z.object({ path: z.string() }),
});

// Event feed for the board (PLG-83): the same rows as `paseo-tasks relay events`, newest first,
// one page at a time — `before` is the last row of the previous page.
export const RELAY_EVENT_TYPES = [
  "launch", "run", "verdict", "status", "backlog", "choice", "notify", "comment", "send", "owner", "archive", "pause", "sleep", "error", "note", "duty", "improve", "lease",
] as const;

export const RELAY_FEED_PERIODS = ["1h", "24h", "7d"] as const;

export const relayEventSchema = z.object({
  id: z.number().int(),
  at: z.string(),
  chainId: z.string(),
  taskId: z.string().nullable(),
  taskKey: z.string().nullable(),
  type: z.enum(RELAY_EVENT_TYPES),
  text: z.string(),
  actor: z.string(),
  dryRun: z.boolean(),
});

export type RelayFeedEvent = z.infer<typeof relayEventSchema>;

export const relayEventsRpc = defineRpc({
  name: "tasks.relay_events",
  input: z
    .object({
      period: z.enum(RELAY_FEED_PERIODS),
      project: z.string().nullable().optional(),
      type: z.enum(RELAY_EVENT_TYPES).nullable().optional(),
      before: z.object({ at: z.string(), id: z.number().int() }).nullable().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    })
    .strict(),
  output: z.object({
    events: z.array(relayEventSchema),
    // The period's start the page was read from (ISO), so «с …» is shown as the server counted it.
    since: z.string(),
    // Task-key prefixes seen in the period, for the project filter.
    projects: z.array(z.string()),
    hasMore: z.boolean(),
  }),
});

// Waits until a time (PLG-35): the board shows «Ждёт до 10.01.2027 09:00» on the task's card.
export const relayWaitsRpc = defineRpc({
  name: "tasks.relay_waits",
  input: z.object({}).strict(),
  output: z.object({
    // timeZone: the zone the time was given in — the work hours of the relay chain of the task's
    // project, else the server's; two chains may have two zones.
    waits: z.array(z.object({ taskId: z.string(), until: z.string(), reason: z.string().nullable(), timeZone: z.string() })),
  }),
});
