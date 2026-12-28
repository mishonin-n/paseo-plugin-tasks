// A comment nobody got goes to Needs you when the relay does not carry the task (PLG-24, design/README.md §19l).
//
// The Telegram plugin only writes a comment with --notify (the owner's answer by a bot button, a message in a
// watched chat) and wakes nobody itself. Tasks wakes by its own rules: a live agent of the card gets the comment
// (upstream `deliverCommentToLatestAgent`, routed by comment-route.ts); a task in a live chain without an agent is
// taken back to work by the relay (the handoff for an owner's answer, `chatIncoming` for a chat message). What is
// left: no agent got it (notifiedCount 0) and no relay carries the task — relay.json missing or broken, the board
// `enabled: false` or `dry-run`, on pause, or the task's project out of the relay. Then the task gets the mark
// `tasks.unanswered_comment_id` and shows in Needs you («Комментарий без адресата»), see server/fork/unanswered.ts.
//
// Only comments written by a script through the CLI or MCP (kind `user`, delivery awaited): the owner's own comment
// on the board is no news to the owner. `domain.createComment` is wrapped, server/domain.ts is not edited (FORK.md).
import type { TasksApiStore, TasksDomain } from "../domain";
import type { Task } from "../types";
import { resolveBoard } from "./board";
import { readRelayConfig } from "./config";
import type { RelayState } from "./state";

type CreateComment = TasksDomain["createComment"];
type CreateCommentInput = Parameters<CreateComment>[0];

export type RelayCarry = { carried: true; chainId: string } | { carried: false; why: string; chainId: string | null };

/** Whether a live chain of relay.json carries the task now, and if not — why, in words for the feed. */
export function relayCarries(store: TasksApiStore, state: RelayState, task: Task): RelayCarry {
  const loaded = readRelayConfig(store.dataDir);
  if (loaded.status === "missing") return { carried: false, why: "эстафеты нет (нет relay.json)", chainId: null };
  if (loaded.status === "invalid") return { carried: false, why: "relay.json с ошибкой, эстафета стоит", chainId: null };
  const chains = loaded.config.chains;
  const fallbackId = chains[0]?.id ?? null;
  const enabled = chains.filter((c) => c.enabled);
  if (enabled.length === 0) return { carried: false, why: "эстафета выключена (enabled: false)", chainId: fallbackId };
  const live = enabled.filter((c) => c.mode === "live");
  if (live.length === 0) return { carried: false, why: "эстафета в пробном режиме (dry-run)", chainId: enabled[0]!.id };
  const prefix = store.tasks.listProjects().find((p) => p.id === task.projectId)?.prefix ?? "";
  const chain = live.find((c) => resolveBoard(store, c).chain.projects.some((p) => p.toUpperCase() === prefix.toUpperCase()));
  if (!chain) return { carried: false, why: `проект ${prefix || task.projectId} вне эстафеты`, chainId: live[0]!.id };
  const paused = state.getChainState(chain.id).paused ?? chain.paused;
  if (paused) return { carried: false, why: "эстафета на паузе", chainId: chain.id };
  return { carried: true, chainId: chain.id };
}

export interface UnansweredDeps {
  store: TasksApiStore;
  domain: TasksDomain;
  state: RelayState;
  log: (message: string) => void;
}

/** Wraps `domain.createComment` (outside comment-route's guard); returns the unwrap. */
export function markUnansweredComments(deps: UnansweredDeps): () => void {
  const target = deps.domain as unknown as { createComment: CreateComment };
  const original = target.createComment;
  const wrapped = async function markUnanswered(this: unknown, input: CreateCommentInput, paseoOverride?: Parameters<CreateComment>[1]) {
    const result = await original.call(this ?? deps.domain, input, paseoOverride);
    if (!input.notify || !input.awaitDelivery) return result;
    try {
      mark(deps, result.comment);
    } catch (error) {
      console.warn(`Tasks relay: unanswered comment ${result.comment.id}:`, error);
    }
    return result;
  };
  target.createComment = wrapped as CreateComment;
  return () => {
    if (target.createComment === wrapped) target.createComment = original;
  };
}

function mark(deps: UnansweredDeps, comment: { id: string; taskId: string; kind: string; authorName: string; notifiedCount: number | null }): void {
  if (comment.kind !== "user" || (comment.notifiedCount ?? 0) > 0) return;
  const task = deps.store.tasks.getTask(comment.taskId);
  if (!task || task.status === "done" || task.status === "canceled") return;
  const carry = relayCarries(deps.store, deps.state, task);
  if (carry.carried) return;
  // Something newer happened on the task while the comment was being delivered: it is not unanswered.
  const latest = deps.store.db
    .prepare<[string], { id: string }>("SELECT id FROM comments WHERE task_id = ? ORDER BY id DESC LIMIT 1")
    .get(task.id);
  if (latest?.id !== comment.id) return;
  deps.store.db.prepare<[string, string]>("UPDATE tasks SET unanswered_comment_id = ? WHERE id = ?").run(comment.id, task.id);
  const text = `${task.key}: комментарий от ${comment.authorName} не получил ни один агент, а задачу эстафета не ведёт — ${carry.why}. Задача в Needs you («Комментарий без адресата»).`;
  if (carry.chainId) deps.state.addEvent({ chainId: carry.chainId, taskId: task.id, taskKey: task.key, type: "note", text });
  deps.log(text);
}
