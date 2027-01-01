// A session ZeroSub carried on in a new agent (PLG-94).
//
// When an account runs out, the zerosub plugin starts a new agent in the same workspace with the
// conversation so far (its server/handoff.ts, continueInNewAgent) on another account or provider.
// The new agent is not attached to the task: its only link to the old one is the label naming the
// agent it carries on from. On 27.12 the relay took the failed turn for the end of the executor's
// work, returned DST-46 and PLG-89 to Todo and started a retry — into the folder where the
// continuation was working. So the relay reads that label: the continuation is the same work.
import type { LiveAgent } from "./model";
import { isLimitRefusal, providerKey } from "./provider-limit";
import { approveRunOf, LEAD_STEP, leadRunOf, productRunOf, urgentRunOf } from "./ladder";
import type { RelayRun, RunRole, TurnOutcome } from "./state";

/** ZeroSub's label on the new agent: the id of the agent whose session it carries on. */
export const CONTINUED_FROM_LABEL = "zerosub.continued-from";

const WORKING = new Set(["running", "initializing"]);

/**
 * How long a reviewer that stopped on its account's limit keeps its agent and its copy before they
 * go to the archive (PLG-95): ZeroSub starts the continuation in that copy within a second or two,
 * and a pass may come before it does.
 */
export const CONTINUATION_WAIT_MS = 2 * 60_000;

/**
 * Roles whose agent the relay archives when the turn ends, and so keeps a while after a refusal for
 * the account's limit: the reviewer (PLG-95), the handoff, the product and the lead (PLG-136). The
 * executor is not archived on a failure; the director never is.
 */
export function waitsForContinuation(run: Pick<RelayRun, "role">): boolean {
  return run.role === "reviewer" || run.role === "handoff" || run.role === "product";
}

/** A run that stopped on its account's limit less than CONTINUATION_WAIT_MS ago: its agent (a reviewer's copy too) stays for ZeroSub. */
export function keptForContinuation(run: RelayRun, now: number): boolean {
  return waitsForContinuation(run) && Boolean(run.endedAt) && isLimitRefusal(run) && now - Date.parse(run.endedAt!) < CONTINUATION_WAIT_MS;
}

/**
 * How long a run whose turn failed keeps its place (the executor's slot and task In Progress, the reviewer's
 * check, the product's, lead's, director's or handoff's turn) before the failure is taken for the end of its
 * work (PLG-212 for the executor, PLG-234 for every role). ZeroSub carries a session stopped on its account's
 * limit on in the same agent too — a new turn on another account 1–3 s after the failure (29.12: DST-52,
 * PLG-122); a pass that lands in between waits for this, and the relay looks again right after it.
 */
export const FAILED_TURN_SETTLE_MS = 15_000;

/** When the failed turn of an open run still may be carried on in its agent (ms epoch), else null. */
export function failedTurnSettlesAt(run: Pick<RelayRun, "endedAt" | "lastTurn" | "lastTurnAt">): number | null {
  if (run.endedAt || run.lastTurn !== "failed" || !run.lastTurnAt) return null;
  const at = Date.parse(run.lastTurnAt);
  return Number.isFinite(at) ? at + FAILED_TURN_SETTLE_MS : null;
}

/** Running or starting its turn, or waiting for a permission. */
export function isAtWork(agent: LiveAgent): boolean {
  return WORKING.has(agent.status) || agent.pendingPermissionIds.length > 0;
}

/**
 * The live agents that carry `agentId`'s session on: its own continuation and that one's (a
 * continuation that ran out too is carried on in turn), oldest first.
 */
export function continuationsOf(live: ReadonlyMap<string, LiveAgent>, agentId: string | null | undefined): LiveAgent[] {
  if (!agentId) return [];
  // A label points from the new agent to the old one: walk forward from the old one.
  const children = new Map<string, LiveAgent[]>();
  for (const agent of live.values()) {
    if (!agent.continuedFrom) continue;
    children.set(agent.continuedFrom, [...(children.get(agent.continuedFrom) ?? []), agent]);
  }
  const out: LiveAgent[] = [];
  const seen = new Set<string>([agentId]);
  const queue = [agentId];
  for (let i = 0; i < queue.length; i += 1) {
    for (const child of children.get(queue[i]!) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      out.push(child);
      queue.push(child.id);
    }
  }
  return out.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
}

/**
 * The agent that stands for the session now: the newest continuation that is at work, else the
 * newest one. null: the session has no continuation.
 */
export function continuationOf(live: ReadonlyMap<string, LiveAgent>, agentId: string | null | undefined): LiveAgent | null {
  const list = continuationsOf(live, agentId);
  return list.findLast(isAtWork) ?? list.at(-1) ?? null;
}

/** What the continuation's last turn did, as the decider reads it from the agent (no run kept it yet). */
export function turnOf(agent: LiveAgent): { lastTurn: TurnOutcome; lastTurnAt: string | null; lastError: string | null } | null {
  if (isAtWork(agent)) return null;
  return agent.status === "error"
    ? { lastTurn: "failed", lastTurnAt: agent.updatedAt, lastError: agent.lastError ?? null }
    : { lastTurn: "completed", lastTurnAt: agent.updatedAt, lastError: null };
}

/** «агент 369e2cef-bfdf-4cf4-bf58-d79318d52f19 (codex)»: the whole id, so the agent can be found. */
export function agentLabel(agent: LiveAgent): string {
  const provider = agent.provider ? providerKey(agent.provider) : "";
  return `агент ${agent.id}${provider ? ` (${provider})` : ""}`;
}

// «продакта PLG», «ведущего эпика (план)», «директора по срочному»: who a run of the relay is, for the feed (PLG-136).
export function roleWho(role: RunRole, reason: string | null, form: "genitive" | "instrumental"): string {
  const g = form === "genitive";
  const urgent = urgentRunOf({ reason });
  if (urgent) return urgent.stage === "director" ? (g ? "директора по срочному" : "директором по срочному") : `${g ? "продакта" : "продактом"} ${urgent.prefix} по срочному`;
  if (approveRunOf({ reason })) return g ? "директора по приёмке" : "директором по приёмке";
  const lead = leadRunOf({ reason });
  if (lead) return `${g ? "ведущего" : "ведущим"} эпика (${LEAD_STEP[lead.phase]})`;
  switch (role) {
    case "reviewer":
      return g ? "проверяющего" : "проверяющим";
    case "executor":
      return g ? "исполнителя" : "исполнителем";
    case "handoff":
      return g ? "передающего" : "передающим";
    case "director":
      return g ? "директора" : "директором";
    case "product": {
      const product = productRunOf({ reason, taskId: "" });
      return `${g ? "продакта" : "продактом"}${product ? ` ${product.prefix}` : ""}`;
    }
  }
}
