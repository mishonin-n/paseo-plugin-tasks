// Lists of questions in the relay (owner 2026-12-27, PLG-49): a question goes up the ladder
// executor → product → director → owner and is answered at its own step. The code reads the
// answers of the director and the product like the owner's: a «Вопрос:» task returns to Todo,
// a result or an epic plan is accepted by the director's «да» (an item of the owner's zone in the
// plan waits for the owner in its own sub-task — owner 28.12, PLG-153). Pure helpers over the
// task's comments; decide.ts acts on them.
import type { RelayConfig } from "./config";
import type { CommentView, TaskView } from "./model";
import { ladderAnswer, ladderHandoff, ownerAnswerFor, ownerZoneHeldLine, planOwnerZone, toDirector } from "./prompts";

export const RELAY_AUTHOR_NAME = "Эстафета";

// A question from below: a comment that starts with «Вопрос:» (relay-executor).
export const QUESTION_LINE = /^[\s*_]*Вопрос[\s*_]*:[\s*_]*/i;

// A product run (role "product") is "product:PREFIX:id1,id2" — the question tasks given to that run,
// so a run counts only for the questions it got. Runs from before the list: their own task only.
export function productRunReason(prefix: string, taskIds: readonly string[]): string {
  return `product:${prefix}:${taskIds.join(",")}`;
}

export function productRunOf(run: { reason: string | null; taskId: string }): { prefix: string; taskIds: string[] } | null {
  const match = /^product:([^:]+)(?::(.*))?$/.exec(run.reason ?? "");
  if (!match) return null;
  const listed = (match[2] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  return { prefix: match[1]!.toUpperCase(), taskIds: listed.length > 0 ? listed : [run.taskId] };
}

// Urgent from below (PLG-57, owner 27.12): a comment that starts with «Срочно:» in a task with the
// urgent label. The same ladder, only at once: the product of the task's project, then — on
// «К директору: срочно …» — the director; only the director writes to the owner.
export const URGENT_LINE = /^[\s*_]*Срочно[\s*_]*:[\s*_]*/i;

export type UrgentStage = "product" | "director";

// An urgent run is "urgent:STAGE:PREFIX:taskId": one task, its stage, its project.
export function urgentRunReason(stage: UrgentStage, prefix: string, taskId: string): string {
  return `urgent:${stage}:${prefix.toUpperCase()}:${taskId}`;
}

export function urgentRunOf(run: { reason: string | null }): { stage: UrgentStage; prefix: string; taskId: string } | null {
  const match = /^urgent:(product|director):([^:]+):(.+)$/.exec(run.reason ?? "");
  return match ? { stage: match[1] as UrgentStage, prefix: match[2]!.toUpperCase(), taskId: match[3]! } : null;
}

// Acceptance wakes the director at once (PLG-300, owner 01.01.2027): the reviewer's verdict «приёмка
// владельца», an epic plan for approval, «Вопрос: директору — приёмка эпика» with question in an epic.
// One director run per case: "approve:PREFIX:taskId:case", the case being "review:<reviewer run>",
// "plan:<In Review since>" or "epic:<question comment>".
export function approveRunReason(prefix: string, taskId: string, caseKey: string): string {
  return `approve:${prefix.toUpperCase()}:${taskId}:${caseKey}`;
}

export function approveRunOf(run: { reason: string | null }): { prefix: string; taskId: string; caseKey: string } | null {
  const match = /^approve:([^:]+):([^:]+):(.+)$/.exec(run.reason ?? "");
  return match ? { prefix: match[1]!.toUpperCase(), taskId: match[2]!, caseKey: match[3]! } : null;
}

// The lead's question for the epic's acceptance (prompts.ts, the final step): «Вопрос: директору — приёмка эпика…».
export const EPIC_ACCEPTANCE_LINE = /^[\s*_]*Вопрос[\s*_]*:[\s*_]*директору[\s*_]*[—–-]+[\s*_]*приёмк[аеуи][\s*_]+эпика/i;

// The lead of an epic (PLG-85, design §16): the product of the epic's project, launched by the
// relay on the epic itself. "lead:PREFIX:taskId:phase" — "plan" writes the plan for approval,
// "slice" cuts the approved plan into sub-tasks. Role "product": the same preset and skill.
// After slicing (PLG-158, §16.3–§16.5): "run" — questions «Ведущему:» from sub-tasks, verdicts of their
// checks, the answer to the lead's own question; "final" — all sub-tasks closed; "wrap" — the lead
// made lead.maxTurns turns: it writes the journal and ends, the next event starts a new lead.
export type LeadPhase = "plan" | "slice" | "run" | "final" | "wrap";

// The step in words, for the feed and the prompts.
export const LEAD_STEP: Record<LeadPhase, string> = { plan: "план", slice: "нарезка", run: "ход эпика", final: "финал", wrap: "замена ведущего" };

export function leadRunReason(prefix: string, taskId: string, phase: LeadPhase): string {
  return `lead:${prefix.toUpperCase()}:${taskId}:${phase}`;
}

export function leadRunOf(run: { reason: string | null }): { prefix: string; taskId: string; phase: LeadPhase } | null {
  const match = /^lead:([^:]+):([^:]+):(plan|slice|run|final|wrap)$/.exec(run.reason ?? "");
  return match ? { prefix: match[1]!.toUpperCase(), taskId: match[2]!, phase: match[3] as LeadPhase } : null;
}

// The relay's own comments in an epic that hand the next step to its lead (decide.ts, «Epic plan»).
export const LEAD_APPROVED_LINE = /^Эстафета: план одобрен/;
export const LEAD_REMARKS_LINE = /^Эстафета: правки к плану/;

export interface UpperAnswer {
  comment: CommentView;
  text: string;
  // "владелец", "директор", "продакт"…
  who: string;
}

// A «Вопрос:» comment: someone's below, or the relay's own (a launch it refused over the task's
// settings, PLG-102). Other system comments (status and label lines) are never questions.
export function isQuestionComment(comment: CommentView): boolean {
  return QUESTION_LINE.test(comment.body) && (comment.kind !== "system" || comment.authorName === RELAY_AUTHOR_NAME);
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

// Comments of the roles up the ladder after `since` that pass the question further up («Директор: в
// пачку владельцу …», PLG-125): the question is in hand above, not answered.
export function ladderHandoffs(task: TaskView, since: string, roles: readonly string[]): CommentView[] {
  return task.comments.filter((c) => c.createdAt > since && c.kind !== "system" && !isOwnerComment(c) && ladderHandoff(c.body, roles) !== null);
}

// Handoffs of the roles above the product (relay.json `ladder.accept`, the director) after `since` that
// carry the question to the owner — «Директор: в пачку владельцу …», «… к владельцу …», «question остаётся
// до ответа владельца» (PLG-238): the question waits at the owner's step, the product is not woken for it.
// A handoff down («Директор: передаю продакту …») names neither the owner nor the batch and still asks.
const TO_OWNER = /(?<![а-яё])(?:владельц|пачк)/i;
export function ownerHandoffs(config: RelayConfig, task: TaskView, since: string): CommentView[] {
  return ladderHandoffs(task, since, config.ladder.accept).filter((c) => TO_OWNER.test(c.body));
}

// The role that wrote `comment` changed the labels after it and left question on (PLG-125, AUT-11:
// the director took urgent off and kept question): its comment is no answer, the question is open.
export function questionKeptBy(task: TaskView, comment: CommentView, questionLabel: string): boolean {
  const last = labelChanges(task).filter((change) => change.author === comment.authorName && change.at >= comment.createdAt).at(-1);
  return last !== undefined && last.labels.includes(questionLabel);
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

// Created straight in On Hold: no status change in the comments at all (createTask writes none).
function onHoldSinceCreation(task: TaskView): boolean {
  return task.status === "on_hold" && !task.comments.some((c) => c.kind === "system" && /^Status changed to /.test(c.body));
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

// The Telegram listener's comment for a message in a watched chat (paseo-plugin-telegram `clientIncomingBody`, PLG-24):
// the plugin only writes it with --notify; with no live agent the relay takes the card back to work.
export const CHAT_INCOMING_LINE = /^\*\*Слушатель Telegram: новый ответ в (.+?)\*\*/;

/** The latest incoming chat message on the task after `since`, with the chat's name; null when none. */
export function chatIncoming(task: TaskView, since: string): { comment: CommentView; chat: string } | null {
  for (let i = task.comments.length - 1; i >= 0; i -= 1) {
    const c = task.comments[i]!;
    if (c.createdAt <= since) break;
    const match = c.kind === "system" ? null : CHAT_INCOMING_LINE.exec(c.body);
    if (match) return { comment: c, chat: match[1]! };
  }
  return null;
}

// The question label taken off an On Hold task by someone other than the relay, later than it was put
// On Hold: the question is answered. Returns who took it off and when, or null.
// A task created straight in On Hold with question has neither record (createTask writes no status or
// label line): it is held since its creation, and it had the question when it was asked there — a
// «Вопрос:» line in a comment or the description, or `seen` (a product run was given it). Created
// On Hold without either: a deliberate hold, a later label change does not resume it.
export function questionRemoved(task: TaskView, questionLabel: string, seen = false): { author: string; at: string } | null {
  if (task.labels.includes(questionLabel)) return null;
  const fromCreation = onHoldSinceCreation(task);
  const held = lastOnHold(task) ?? (fromCreation ? task.createdAt : null);
  if (!held) return null;
  const asked = task.comments.some(isQuestionComment) || (task.description ?? "").split(/\r?\n/).some((l) => QUESTION_LINE.test(l));
  let had = fromCreation && (seen || asked);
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

// The open question of a task with the question label (PLG-103). "line": its last «Вопрос:» comment,
// no answer up the ladder after it. Without one the label alone still asks (an executor's «Не
// воспроизводится» with question and no «Вопрос:» line, SRC-17): "comment" — the last own comment
// after the last answer (not a system line, not the owner's, not an answer or «К директору:»);
// "label" — none either: a stand-in at the time the label was set, if that is after the last answer.
// Null — the question is answered, or the relay put the label itself (it routes those cases on its own) (the owner's answer wakes the handoff; a role's returns it to Todo).
// `runs` — the relay's runs on record: once the question was given to a product (a product run on
// this task started after the last answer and after the label was put), comments written since are
// the handling of that question, not a new one — else a product's «решения пока нет» would become the
// question, the product would be launched again and never passed up (PLG-103 review). Comments of
// the relay's role sessions (product, director, reviewer, handoff) are never the question either.
// A new question after that is a «Вопрос:» line, or an answer and a new hold.
// Null too while the director's handoff to the owner (ownerHandoffs) is newer than the last answer and the
// last «Вопрос:» line: the question is at the owner's step (PLG-238); his answer or a new «Вопрос:» asks again.
export type OpenQuestion = { comment: CommentView; by: "line" | "comment" | "label" };
export type QuestionRun = { role: string; reason: string | null; taskId: string; agentId: string | null; startedAt: string };

export function openQuestion(config: RelayConfig, tasks: readonly TaskView[], task: TaskView, questionLabel: string, runs: readonly QuestionRun[] = []): OpenQuestion | null {
  const answers = upperAnswers(config, tasks, task, "", "answer");
  const lastAnswer = answers.at(-1)?.comment.createdAt ?? "";
  const line = task.comments.filter(isQuestionComment).at(-1);
  // Carried to the owner after it (PLG-238, DST-82 30.12): the question is at the owner's step, not the product's.
  const carried = ownerHandoffs(config, task, [lastAnswer, line?.createdAt ?? ""].sort().at(-1)!).at(-1);
  if (carried) return null;
  if (line && line.createdAt > lastAnswer) return { comment: line, by: "line" };
  // The relay put the label itself and routed the case (the third return → the director): not a question for the product.
  if (questionLabelAuthor(task, questionLabel) === RELAY_AUTHOR_NAME) return null;
  const answerIds = new Set(answers.map((a) => a.comment.id));
  const asked = [lastAnswer, questionLabelAddedAt(task, questionLabel) ?? ""].sort().at(-1)!;
  const givenAt = runs
    .filter((r) => r.role === "product" && r.startedAt > asked && (productRunOf(r)?.taskIds.includes(task.id) ?? false))
    .map((r) => r.startedAt)
    .sort()[0];
  const roleThreads = new Set(runs.filter((r) => r.role !== "executor" && r.agentId).map((r) => r.agentId!));
  const own = task.comments
    .filter(
      (c) =>
        c.kind !== "system" &&
        c.createdAt > lastAnswer &&
        (givenAt === undefined || c.createdAt < givenAt) &&
        !(c.threadId && roleThreads.has(c.threadId)) &&
        !answerIds.has(c.id) &&
        !isOwnerComment(c) &&
        toDirector(c.body) === null,
    )
    .at(-1);
  if (own) return { comment: own, by: "comment" };
  const since = questionSince(task, questionLabel);
  if (since <= lastAnswer) return null;
  return {
    comment: {
      id: `question-label:${task.id}:${since}`,
      kind: "system",
      authorName: RELAY_AUTHOR_NAME,
      threadId: null,
      body: QUESTION_LABEL_ONLY,
      createdAt: since,
    },
    by: "label",
  };
}

// The change that put the question label on last, or null if the comments do not say.
function questionLabelAdded(task: TaskView, questionLabel: string): { author: string; at: string } | null {
  let added: { author: string; at: string } | null = null;
  let had = false;
  for (const change of labelChanges(task)) {
    const has = change.labels.includes(questionLabel);
    if (has && !had) added = { author: change.author, at: change.at };
    had = has;
  }
  return added;
}

function questionLabelAuthor(task: TaskView, questionLabel: string): string | null {
  return questionLabelAdded(task, questionLabel)?.author ?? null;
}

function questionLabelAddedAt(task: TaskView, questionLabel: string): string | null {
  return questionLabelAdded(task, questionLabel)?.at ?? null;
}

export const QUESTION_LABEL_ONLY = "метка question без комментария «Вопрос:» — прочитай задачу и реши, что с ней делать";

// The question's text for the product and the director's notices: without the «Вопрос:» word; a
// comment without it is marked so (PLG-103).
export function questionText(open: OpenQuestion): string {
  if (open.by === "line") return open.comment.body.replace(QUESTION_LINE, "");
  if (open.by === "comment") return `(метка question, комментария «Вопрос:» нет — последний комментарий) ${open.comment.body}`;
  return open.comment.body;
}

// ── Epic plan (§16.2) ──
export type PlanDecision =
  // Nobody has answered yet: the plan waits (approve set, one notice).
  | { kind: "wait" }
  // Approved. `ownerItems`: the plan's items of the owner's zone (planOwnerZone) — they do not hold
  // the plan (owner 28.12, AUT-3; PLG-153): each waits for the owner's «да» in its own sub-task.
  | { kind: "approved"; who: string; commentId: string | null; ownerItems: string[] }
  // Remarks: the lead reworks the plan.
  | { kind: "remarks"; who: string; commentId: string };

// The owner's answer said in a conversation and recorded by the agent he said it to (PLG-132):
// a comment that starts «Владелец DD.MM: …» — also «Владелец DD.MM HH:MM: …», «Владелец ответил
// DD.MM: …» (bold allowed); the text after the colon is his answer, «утверждаю» in quotes too.
// The date tells it from a remark about the owner. Not a record: comments of the relay's own runs
// (`relayThreads`: executor, reviewer, product and lead, handoff — none of them talks to the owner),
// system lines, the owner's own comments (those are read by ownerAnswers).
export const OWNER_RECORD_LINE =
  /^[\s*_]*владелец(?:\s+ответил)?(?:\s+(?:в\s+разговоре|голосом|устно))?\s+(\d{1,2}\.\d{1,2}(?:\.\d{2,4})?)(?:\s+(?:в\s+)?\d{1,2}:\d{2})?[\s*_]*:[\s*_]*([\s\S]*)$/i;

export function recordedOwnerAnswers(task: TaskView, since: string, relayThreads: ReadonlySet<string>): UpperAnswer[] {
  const out: UpperAnswer[] = [];
  for (const comment of task.comments) {
    if (comment.createdAt <= since || comment.kind === "system" || isOwnerComment(comment)) continue;
    if (comment.threadId && relayThreads.has(comment.threadId)) continue;
    const match = OWNER_RECORD_LINE.exec(comment.body);
    if (match) out.push({ comment, text: match[2]!.trim(), who: "владелец" });
  }
  return out;
}

export function planDecision(
  config: RelayConfig,
  tasks: readonly TaskView[],
  epic: TaskView,
  since: string,
  approveLabel: string,
  isYes: (text: string) => boolean,
  relayThreads: ReadonlySet<string> = new Set(),
): PlanDecision {
  const zone = planOwnerZone(epic.description ?? "");
  const answers = [...upperAnswers(config, tasks, epic, since, "accept"), ...recordedOwnerAnswers(epic, since, relayThreads)].sort((a, b) => a.comment.createdAt.localeCompare(b.comment.createdAt));
  // The first answer decides: the director's «да» approves the plan with items of the owner's zone
  // too — those wait for him in their own sub-tasks (ownerZoneHold).
  const first = answers[0];
  if (first) return isYes(first.text) ? { kind: "approved", who: first.who, commentId: first.comment.id, ownerItems: zone } : { kind: "remarks", who: first.who, commentId: first.comment.id };
  // approve taken off by someone other than the relay.
  if (!epic.labels.includes(approveLabel)) {
    let had = false;
    for (const change of labelChanges(epic)) {
      const has = change.labels.includes(approveLabel);
      if (had && !has && change.at > since && change.author !== RELAY_AUTHOR_NAME) {
        return { kind: "approved", who: change.author === "You" ? "владелец" : change.author, commentId: null, ownerItems: zone };
      }
      had = has;
    }
  }
  return { kind: "wait" };
}

// A sub-task of an epic with an item of the owner's zone (PLG-153, design §16.2): a line of its
// description «Зона владельца: п. N — что решает владелец» (prompts.ts ownerZoneHeldLine). It is
// not given to an executor until the owner's «да» in it: his comment (the bot's button, the app,
// a «KEY: да» line of a batched answer) or a record «Владелец DD.MM: «…»» by the one he said it to
// (PLG-132). The newest such answer since the task was made decides; other words keep it held —
// the director and the lead rework the sub-task (the line «Зона владельца: нет — …» lets it go).
// null: no held line, or not a sub-task.
export interface OwnerZoneHold {
  item: string;
  // The owner's newest answer in the task, if any.
  answer: UpperAnswer | null;
  // true while the task waits for the owner (no answer, or the newest is not «да»).
  held: boolean;
}

export function ownerZoneHold(
  tasks: readonly TaskView[],
  task: TaskView,
  isYes: (text: string) => boolean,
  relayThreads: ReadonlySet<string> = new Set(),
): OwnerZoneHold | null {
  if (!task.parentId) return null;
  const item = ownerZoneHeldLine(task.description);
  if (!item) return null;
  const answer =
    [...ownerAnswers(tasks, task, task.createdAt).map((a) => ({ ...a, who: "владелец" })), ...recordedOwnerAnswers(task, task.createdAt, relayThreads)]
      .sort((a, b) => a.comment.createdAt.localeCompare(b.comment.createdAt))
      .at(-1) ?? null;
  return { item, answer, held: !answer || !isYes(answer.text) };
}

// The lead's question in the current step of an epic (PLG-85 review rounds 1–2). The lead that can
// not go on without a decision from above asks «Вопрос:» with the question label and ends its turn;
// the answer starts the step anew, as the relay's hand-over comments do. Only a question asked while
// one of the lead's turns on this step went on counts (`turns`: each from its start to its end plus
// a little slack) —
// a question or the label of someone else on an epic whose step is long over (sliced, living for
// weeks) does not bring the lead back. Returns the newest such question (the «Вопрос:» comment, or
// the label put on without one) and what answered it: the first answer up the ladder after it — not
// the product's, the lead is the product — or the label taken off by someone other than the relay,
// whichever came first. null: no question in the turn.
export function leadQuestion(
  config: RelayConfig,
  tasks: readonly TaskView[],
  task: TaskView,
  turns: readonly { from: string; to: string }[],
  questionLabel: string,
): { askedAt: string; answer: UpperAnswer | null; resumedAt: string | null } | null {
  const inTurn = (at: string) => turns.some((turn) => at >= turn.from && at <= turn.to);
  const asked = task.comments.filter((c) => c.kind !== "system" && inTurn(c.createdAt) && QUESTION_LINE.test(c.body)).at(-1);
  const changes = labelChanges(task);
  let labelAt: string | null = null;
  let had = false;
  for (const change of changes) {
    const has = change.labels.includes(questionLabel);
    if (has && !had && inTurn(change.at)) labelAt = change.at;
    had = has;
  }
  const askedAt = [asked?.createdAt, labelAt].filter((at): at is string => Boolean(at)).sort().at(-1);
  if (!askedAt) return null;
  const answer = upperAnswers(config, tasks, task, askedAt, "answer").find((a) => a.who !== "продакт") ?? null;
  let removedAt: string | null = null;
  had = false;
  for (const change of changes) {
    const has = change.labels.includes(questionLabel);
    if (had && !has && change.at > askedAt && change.author !== RELAY_AUTHOR_NAME && !removedAt) removedAt = change.at;
    had = has;
  }
  const resumedAt = [answer?.comment.createdAt, removedAt].filter((at): at is string => Boolean(at)).sort()[0] ?? null;
  return { askedAt, answer, resumedAt };
}
