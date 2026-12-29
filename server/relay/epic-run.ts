// The epic after slicing (PLG-158, design/README.md §16.3–§16.5): questions of sub-tasks to the lead,
// verdicts of their checks to the lead's journal, the final step, the lead replaced after
// lead.maxTurns turns. Pure: facts in, what the lead is owed out; decide.ts acts on it.
//
// No relay_inbox table: what the lead is owed is read from the facts on every pass — a «Ведущему:»
// without an answer in a sub-task, a reviewer's verdict on a sub-task that ended after the last turn
// of the lead, the answer to the lead's own «Вопрос:» in the epic. «After the last turn» is the start
// of the newest lead turn of the epic that did not fail (the wrap turn not counted): a failed turn
// leaves its items for the retry, a turn that went well took them.
import { isOwnerComment, labelChanges, RELAY_AUTHOR_NAME, type UpperAnswer } from "./ladder";
import type { CommentView, TaskView } from "./model";
import type { RelayRun } from "./state";

// «Ведущему: …» — an executor's or a reviewer's question to the lead of its epic (relay-executor).
export const ASK_LEAD_LINE = /^[\s*_]*Ведущему[\s*_]*:[\s*_]*/i;
// «Ведущий: …» — the lead's answer in the sub-task (the lead's prompt asks it to start so).
export const LEAD_ANSWER_LINE = /^[\s*_]*Ведущий[\s*_]*:[\s*_]*/i;

export interface LeadAsk {
  question: CommentView;
  // The first answer after the question: «Ведущий: …», a comment of a lead's session, the owner's.
  answer: CommentView | null;
  // ask-lead taken off after the question by someone other than the relay (the lead, a person).
  removed: { author: string; at: string } | null;
}

/** The newest «Ведущему:» of the task and what answered it; null — no such question. */
export function leadAsk(task: TaskView, leadAgents: ReadonlySet<string>, askLeadLabel: string): LeadAsk | null {
  let index = -1;
  task.comments.forEach((c, i) => {
    if (c.kind !== "system" && ASK_LEAD_LINE.test(c.body)) index = i;
  });
  if (index < 0) return null;
  const question = task.comments[index]!;
  const answer =
    task.comments.slice(index + 1).find((c) => {
      if (c.kind === "system" || ASK_LEAD_LINE.test(c.body)) return false;
      if (c.threadId && c.threadId === question.threadId) return false;
      return LEAD_ANSWER_LINE.test(c.body) || (c.threadId !== null && leadAgents.has(c.threadId)) || isOwnerComment(c);
    }) ?? null;
  let removed: LeadAsk["removed"] = null;
  let had = false;
  for (const change of labelChanges(task)) {
    const has = change.labels.includes(askLeadLabel);
    if (had && !has && change.at >= question.createdAt && change.author !== RELAY_AUTHOR_NAME && !removed) removed = { author: change.author, at: change.at };
    had = has;
  }
  return { question, answer, removed };
}

export type LeadItem =
  | { kind: "question"; taskId: string; key: string; at: string; commentId: string; text: string; fresh: boolean }
  | { kind: "verdict"; taskId: string; key: string; at: string; commentId: string | null; verdict: "accepted" | "returned" | "owner"; detail: string | null }
  | { kind: "answer"; at: string; commentId: string | null; who: string; text: string };

const VERDICTS = new Set(["accepted", "returned", "owner"]);

export const VERDICT_WORDS: Record<"accepted" | "returned" | "owner", string> = {
  accepted: "принято (Done)",
  returned: "вернуть на доработку",
  owner: "приёмка выше (директор, владелец — если его зона)",
};

export interface EpicInboxInput {
  subs: readonly TaskView[];
  // The relay's runs per task (decide.ts allRuns).
  runsOf: (taskId: string) => readonly RelayRun[];
  leadAgents: ReadonlySet<string>;
  askLeadLabel: string;
  // Start of the newest lead turn of the epic that went well; null — the relay never led it.
  cursor: string | null;
  // The answer up the ladder to the lead's own question, asked in a turn after slicing.
  answer?: { at: string; answer: UpperAnswer | null; removedBy: string | null } | null;
}

/** What the lead is owed: open questions of sub-tasks (fresh — asked since the cursor), verdicts since it, the answer. */
export function epicInbox(input: EpicInboxInput): LeadItem[] {
  const items: LeadItem[] = [];
  for (const sub of input.subs) {
    if (sub.status === "done" || sub.status === "canceled" || !sub.labels.includes(input.askLeadLabel)) continue;
    const ask = leadAsk(sub, input.leadAgents, input.askLeadLabel);
    if (!ask || ask.answer || ask.removed) continue;
    const fresh = input.cursor === null || ask.question.createdAt >= input.cursor;
    items.push({ kind: "question", taskId: sub.id, key: sub.key, at: ask.question.createdAt, commentId: ask.question.id, text: ask.question.body.replace(ASK_LEAD_LINE, "").trim(), fresh });
  }
  if (input.cursor !== null) {
    for (const sub of input.subs) {
      for (const run of input.runsOf(sub.id)) {
        if (run.role !== "reviewer" || !run.endedAt || !run.outcome || !VERDICTS.has(run.outcome) || run.endedAt < input.cursor) continue;
        items.push({ kind: "verdict", taskId: sub.id, key: sub.key, at: run.endedAt, commentId: run.reportCommentId, verdict: run.outcome as "accepted" | "returned" | "owner", detail: run.detail });
      }
    }
    const a = input.answer;
    if (a && a.at >= input.cursor) {
      items.push(
        a.answer
          ? { kind: "answer", at: a.at, commentId: a.answer.comment.id, who: a.answer.who, text: a.answer.text }
          : { kind: "answer", at: a.at, commentId: null, who: a.removedBy ?? "?", text: "метку question сняли без ответа — посмотри комментарии эпика" },
      );
    }
  }
  return items.sort((x, y) => x.at.localeCompare(y.at));
}

/** Items that wake the lead: fresh questions, verdicts and the answer (an older open question rides along). */
export function wakes(items: readonly LeadItem[]): boolean {
  return items.some((i) => i.kind !== "question" || i.fresh);
}

/** All sub-tasks closed: the newest close; null — some still open (or none at all). */
export function allClosedAt(subs: readonly TaskView[]): string | null {
  if (subs.length === 0 || subs.some((t) => t.status !== "done" && t.status !== "canceled")) return null;
  const closes = subs.map((t) => {
    const change = [...t.comments].reverse().find((c) => c.kind === "system" && /^Status changed to (Done|Canceled)\b/.test(c.body));
    return change?.createdAt ?? t.updatedAt;
  });
  return closes.sort().at(-1)!;
}

const VERDICT_SHORT: Record<"accepted" | "returned" | "owner", string> = { accepted: "принято", returned: "вернуть", owner: "приёмка выше" };

/** «: Вопрос из PLG-7, вердикт PLG-8 (принято), ответ на вопрос ведущего (директор)» — for the feed; "" without items. */
export function leadCarries(items: readonly LeadItem[]): string {
  if (items.length === 0) return "";
  const parts = items.map((i) =>
    i.kind === "question" ? `${i.fresh ? "Вопрос" : "ещё без ответа — вопрос"} из ${i.key}` : i.kind === "verdict" ? `вердикт ${i.key} (${VERDICT_SHORT[i.verdict]})` : `ответ на вопрос ведущего (${i.who})`,
  );
  return `: ${parts.join(", ")}`;
}
