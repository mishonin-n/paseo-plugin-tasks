// A session ZeroSub carried on in a new agent (PLG-94).
//
// When an account runs out, the zerosub plugin starts a new agent in the same workspace with the
// conversation so far (its server/handoff.ts, continueInNewAgent) on another account or provider.
// The new agent is not attached to the task: its only link to the old one is the label naming the
// agent it carries on from. On 27.12 the relay took the failed turn for the end of the executor's
// work, returned DST-46 and PLG-89 to Todo and started a retry — into the folder where the
// continuation was working. So the relay reads that label: the continuation is the same work.
import type { LiveAgent } from "./model";
import { providerKey } from "./provider-limit";
import type { TurnOutcome } from "./state";

/** ZeroSub's label on the new agent: the id of the agent whose session it carries on. */
export const CONTINUED_FROM_LABEL = "zerosub.continued-from";

const WORKING = new Set(["running", "initializing"]);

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
