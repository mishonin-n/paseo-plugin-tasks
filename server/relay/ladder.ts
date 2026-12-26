// Lists of questions in the relay (owner 2026-12-27, PLG-49): a question goes up the ladder
// executor → product → director → owner and is answered at its own step. The code reads the
// answers of the director and the product like the owner's: a «Вопрос:» task returns to Todo,
// a result or an epic plan is accepted by the director's «да» (the owner's — if the plan has
// items of his zone). Pure helpers over the task's comments; decide.ts acts on them.
import type { RelayConfig } from "./config";
import type { CommentView, TaskView } from "./model";
import { ladderAnswer, ownerAnswerFor, planOwnerZone } from "./prompts";

export const RELAY_AUTHOR_NAME = "Эстафета";

export interface UpperAnswer {
  comment: CommentView;
  text: string;
  // "владелец", "директор", "продакт"…
  who: string;
}

// The owner writes from the app ("You") or by Telegram (the bridge's comment header).
export function isOwnerComment(comment: CommentView): boolean {
  return (comment.kind === "user" && comment.authorName === "You") || comment.body.startsWith("**Владелец ответил в Telegram**");
}

// Owner comments after `since` meant for `task` (prompts.ts ownerAnswerFor): in the task itself,
// and «KEY: …» lines of a batched answer that landed in another task. Oldest first.
export function ownerAnswers(tasks: readonly TaskView[], task: TaskView, since: string): { comment: CommentView; text: string }[] {
  const out: { comment: CommentView; text: string }[] = [];
  for (const host of tasks) {
    for (const comment of host.comments) {
      if (comment.createdAt <= since || !isOwnerComment(comment)) continue;
      const text = ownerAnswerFor(comment.body, task.key, host.id === task.id);
      if (text !== null) out.push({ comment, text });
    }
  }
  return out.sort((a, b) => a.comment.createdAt.localeCompare(b.comment.createdAt));
}

// Answers of the roles up the ladder (relay.json `ladder`) in the task itself after `since`.
export function ladderAnswers(task: TaskView, since: string, roles: readonly string[]): UpperAnswer[] {
  const out: UpperAnswer[] = [];
  for (const comment of task.comments) {
    if (comment.createdAt <= since || comment.kind === "system" || isOwnerComment(comment)) continue;
    const answer = ladderAnswer(comment.body, roles);
    if (answer) out.push({ comment, text: answer.text, who: answer.role });
  }
  return out;
}

// The owner's and the ladder's answers together, oldest first.
// purpose "answer": a question (owner, director, product); "accept": a result or a plan (owner, director).
export function upperAnswers(config: RelayConfig, tasks: readonly TaskView[], task: TaskView, since: string, purpose: "answer" | "accept"): UpperAnswer[] {
  const owner = ownerAnswers(tasks, task, since).map((a) => ({ ...a, who: "владелец" }));
  const roles = purpose === "answer" ? config.ladder.answer : config.ladder.accept;
  return [...owner, ...ladderAnswers(task, since, roles)].sort((a, b) => a.comment.createdAt.localeCompare(b.comment.createdAt));
}

// "Labels changed to a, b by X" / "Labels cleared by X" (domain.ts) → the label set after the change.
export function labelChanges(task: TaskView): { labels: string[]; author: string; at: string }[] {
  const out: { labels: string[]; author: string; at: string }[] = [];
  for (const comment of task.comments) {
    if (comment.kind !== "system") continue;
    const line = comment.body.split("\n")[0]!;
    const cleared = /^Labels cleared by (.+)$/.exec(line);
    if (cleared) {
      out.push({ labels: [], author: cleared[1]!, at: comment.createdAt });
      continue;
    }
    const changed = /^Labels changed to (.*?) by (.+)$/.exec(line);
    if (changed) out.push({ labels: changed[1]!.split(",").map((l) => l.trim()).filter(Boolean), author: changed[2]!, at: comment.createdAt });
  }
  return out;
}

function lastOnHold(task: TaskView): string | null {
  let at: string | null = null;
  for (const comment of task.comments) {
    if (comment.kind === "system" && /^Status changed to On Hold\b/.test(comment.body)) at = comment.createdAt;
  }
  return at;
}

// When the open question was asked: the newer of the last On Hold and the last time the label was
// added; the task's creation if neither is in the comments.
export function questionSince(task: TaskView, questionLabel: string): string {
  let added: string | null = null;
  let had = false;
  for (const change of labelChanges(task)) {
    const has = change.labels.includes(questionLabel);
    if (has && !had) added = change.at;
    had = has;
  }
  const held = lastOnHold(task);
  return [added, held].filter((at): at is string => Boolean(at)).sort().at(-1) ?? task.createdAt;
}

// The question label taken off an On Hold task by someone other than the relay, later than it was put
// On Hold: the question is answered. Returns who took it off and when, or null.
export function questionRemoved(task: TaskView, questionLabel: string): { author: string; at: string } | null {
  if (task.labels.includes(questionLabel)) return null;
  const held = lastOnHold(task);
  if (!held) return null;
  let had = false;
  let removed: { author: string; at: string } | null = null;
  for (const change of labelChanges(task)) {
    const has = change.labels.includes(questionLabel);
    if (had && !has) removed = { author: change.author, at: change.at };
    if (has) removed = null;
    had = has;
  }
  // Taken off in the same update that put it On Hold: a deliberate hold (waiting for people), not an answer.
  if (!removed || removed.at <= held || removed.author === RELAY_AUTHOR_NAME) return null;
  return removed;
}

// ── Epic plan (§16.2) ──
export type PlanDecision =
  // Nobody has answered yet: the plan waits (approve set, one notice).
  | { kind: "wait" }
  | { kind: "approved"; who: string; commentId: string | null }
  // Remarks: the lead reworks the plan.
  | { kind: "remarks"; who: string; commentId: string }
  // The director said «да», but the plan has items of the owner's zone: the owner decides.
  | { kind: "owner-zone"; who: string; commentId: string; items: string[] };

export function planDecision(
  config: RelayConfig,
  tasks: readonly TaskView[],
  epic: TaskView,
  since: string,
  approveLabel: string,
  isYes: (text: string) => boolean,
): PlanDecision {
  const zone = planOwnerZone(epic.description ?? "");
  for (const answer of upperAnswers(config, tasks, epic, since, "accept")) {
    if (!isYes(answer.text)) return { kind: "remarks", who: answer.who, commentId: answer.comment.id };
    if (answer.who === "владелец" || zone.length === 0) return { kind: "approved", who: answer.who, commentId: answer.comment.id };
    // The director's «да» over the owner's zone: wait for the owner's own answer.
    const later = upperAnswers(config, tasks, epic, answer.comment.createdAt, "accept").find((a) => a.who === "владелец");
    if (!later) return { kind: "owner-zone", who: answer.who, commentId: answer.comment.id, items: zone };
    return isYes(later.text) ? { kind: "approved", who: "владелец", commentId: later.comment.id } : { kind: "remarks", who: "владелец", commentId: later.comment.id };
  }
  // approve taken off: by the owner always; by anyone else only without the owner's zone.
  if (!epic.labels.includes(approveLabel)) {
    let had = false;
    for (const change of labelChanges(epic)) {
      const has = change.labels.includes(approveLabel);
      if (had && !has && change.at > since && change.author !== RELAY_AUTHOR_NAME && (change.author === "You" || zone.length === 0)) {
        return { kind: "approved", who: change.author === "You" ? "владелец" : change.author, commentId: null };
      }
      had = has;
    }
  }
  return { kind: "wait" };
}
