// Fork tests (FORK.md): where a notified comment goes when the relay runs (PLG-111, design §19i).
// 27.12 DST-47: the executor's run had closed («Ждёт DST-45»); the product's comment with --notify
// went, as upstream does, to the author of the latest agent comment — the old session — which took
// the task In Progress outside any run. End to end: test/relay-flow.test.ts, scenarios «PLG-111».
import { describe, expect, it } from "vitest";
import { askerOf, commentPrompt, isAliveAgent, routeComment } from "../server/relay/comment-route";
import type { RelayRun } from "../server/relay/state";

function run(patch: Partial<RelayRun>): RelayRun {
  return {
    id: "run", chainId: "factory", role: "executor", taskId: "t-47", agentId: null, workspaceId: "w-47", presetName: "Dev", provider: "claude",
    attempt: 1, reason: "queue", startedAt: "2026-12-27T10:20:34.910Z", endedAt: null, outcome: null, detail: null, reportCommentId: null,
    suggestion: null, headBefore: null, turns: 1, lastTurn: null, lastTurnAt: null, lastError: null, lastMessage: null, nudgeTurns: null,
    handedOffTo: null, reviewCopy: null, headRef: null, baseBranch: null, baseCommit: null, ...patch,
  };
}

const OLD = "227c14aa";
const closed = run({ id: "r-old", agentId: OLD, endedAt: "2026-12-27T10:21:24.071Z", outcome: "waiting", detail: "ждёт другую задачу" });

describe("PLG-111: routeComment", () => {
  it("DST-47: the addressee is a session of a closed run and nobody of the relay works on the task — not delivered", () => {
    expect(routeComment(OLD, [closed], [])).toEqual({ kind: "hold", agentId: OLD, closed });
  });

  it("the task has an open run with an agent at work — the comment goes to it", () => {
    const now = run({ id: "r-new", agentId: "e2", startedAt: "2026-12-28T05:00:00.000Z" });
    expect(routeComment(OLD, [closed], [now])).toMatchObject({ kind: "redirect", agentId: OLD, to: { id: "r-new", agentId: "e2" } });
    // Not back to the agent at work when it writes the comment itself.
    expect(routeComment(OLD, [closed], [now], "e2")).toMatchObject({ kind: "hold" });
    // An open run still launching (no agent yet) is nobody to deliver to.
    expect(routeComment(OLD, [closed], [run({ id: "r-launch", agentId: null })])).toMatchObject({ kind: "hold" });
  });

  it("the latest of the agent's closed runs is named", () => {
    const earlier = run({ id: "r-earlier", agentId: OLD, endedAt: "2026-12-26T09:00:00.000Z", outcome: "reported" });
    expect(routeComment(OLD, [earlier, closed], [])).toMatchObject({ kind: "hold", closed: { id: "r-old" } });
  });

  it("upstream as is: no addressee, an agent the relay never ran, an agent at work in an open run", () => {
    expect(routeComment(null, [], [])).toEqual({ kind: "upstream" });
    expect(routeComment("manual", [], [])).toEqual({ kind: "upstream" });
    // The executor waiting for its lead (ask-lead, In Progress) or a ZeroSub continuation with its run.
    const open = run({ id: "r-open", agentId: OLD });
    expect(routeComment(OLD, [closed, open], [open])).toEqual({ kind: "upstream" });
    // Another agent's runs do not count.
    expect(routeComment(OLD, [run({ id: "x", agentId: "other", endedAt: "2026-12-27T10:00:00.000Z" })], [])).toEqual({ kind: "upstream" });
  });

  it("a redirected comment reads as upstream's", () => {
    expect(commentPrompt("DST-47", "agent (product)", "Начинай от integration/android.")).toBe(
      "New comment on task DST-47 from agent (product): Начинай от integration/android.\n\nTreat this as updated context for your work on this task; reply via `paseo-tasks comment DST-47 --body \"...\"` when relevant.",
    );
  });
});

describe("PLG-235: the agent that asked", () => {
  it("askerOf: --to-agent's id, trimmed; nothing else counts", () => {
    expect(askerOf({ toAgentId: " dir-19 " })).toBe("dir-19");
    expect(askerOf({ toAgentId: "" })).toBeNull();
    expect(askerOf({ toAgentId: 5 })).toBeNull();
    expect(askerOf({})).toBeNull();
    expect(askerOf(null)).toBeNull();
  });

  it("isAliveAgent: there, not archived, not closed", () => {
    expect(isAliveAgent({ agent: { status: "idle", archivedAt: null } })).toBe(true);
    expect(isAliveAgent({ agent: { status: "running" } })).toBe(true);
    expect(isAliveAgent({ agent: { status: "idle", archivedAt: "2026-12-29T14:00:00.000Z" } })).toBe(false);
    expect(isAliveAgent({ agent: { status: "closed", archivedAt: null } })).toBe(false);
    expect(isAliveAgent(null)).toBe(false);
    expect(isAliveAgent({ agent: null })).toBe(false);
  });
});
