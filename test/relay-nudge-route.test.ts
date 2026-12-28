// Fork tests (FORK.md): who the silence nudge of a card reaches when the relay runs (PLG-112, design §19j).
// Upstream's sweep nudges every live thread of a quiet In Progress card — the sessions of the relay's
// closed runs too. End to end: test/relay-flow.test.ts, scenarios «PLG-112».
import { describe, expect, it } from "vitest";
import { closedRunOf } from "../server/relay/comment-route";
import { planNudge } from "../server/relay/nudge-route";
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
const open = run({ id: "r-new", agentId: "e2", startedAt: "2026-12-28T05:00:00.000Z" });
const runs: Record<string, RelayRun[]> = { [OLD]: [closed], e2: [open] };
const runsOf = (id: string) => runs[id] ?? [];
const LIVE = new Set(["factory"]);

describe("PLG-112: planNudge", () => {
  it("the executor of the open run beside the session of a closed run — only the open one is nudged", () => {
    expect(planNudge([OLD, "e2"], runsOf, LIVE)).toEqual({ allowed: ["e2"], excluded: [{ agentId: OLD, closed }] });
  });

  it("only sessions of closed runs on the card — nobody is nudged", () => {
    expect(planNudge([OLD], runsOf, LIVE)).toEqual({ allowed: [], excluded: [{ agentId: OLD, closed }] });
  });

  it("an agent started by hand is nudged as upstream", () => {
    expect(planNudge([OLD, "hand"], runsOf, LIVE)).toEqual({ allowed: ["hand"], excluded: [{ agentId: OLD, closed }] });
  });

  it("upstream as is: no closed session on the card, a closed run of a dry-run chain, no threads", () => {
    expect(planNudge(["e2", "hand"], runsOf, LIVE)).toBeNull();
    expect(planNudge([OLD, "e2"], runsOf, new Set(["other"]))).toBeNull();
    expect(planNudge([], runsOf, LIVE)).toBeNull();
  });

  it("an agent at work in an open run is not a closed session, even with closed runs before", () => {
    const earlier = run({ id: "r-earlier", agentId: "e2", endedAt: "2026-12-26T09:00:00.000Z", outcome: "reported" });
    expect(closedRunOf("e2", [earlier, open])).toBeNull();
    expect(closedRunOf(OLD, [closed])).toBe(closed);
    expect(closedRunOf("hand", [])).toBeNull();
  });
});
