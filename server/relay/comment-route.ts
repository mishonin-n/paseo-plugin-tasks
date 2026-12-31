// A comment wakes only an agent the relay is running (PLG-111, design/README.md §19i).
//
// 27.12 DST-47: the executor's run had closed at 10:21 («Ждёт DST-45», Todo + waiting). At 14:05
// the product commented with --notify and took `waiting` off. Upstream hands a notified comment to
// the agent that wrote the task's latest agent comment (`deliverCommentToLatestAgent`,
// server/domain.ts) — the old session. It woke and took the task In Progress itself, outside any
// run of the relay: no slot, no retry, no «отчитайся», no check after it, and beside the executor
// the queue gives out under the project's limit.
//
// Here `domain.createComment` is wrapped (server/domain.ts is not edited, FORK.md). When the agent
// upstream would wake is a session of a closed run of the relay and is not at work in an open one:
// - the task has an open run with an agent → the comment goes to that agent (the one at work now);
// - otherwise → it is not delivered; the task goes on through the relay (a task that waited for
//   another one is carried on as a continuation by the queue, decide.ts «Waited for another task»);
// - the author is the task's open run itself (the executor commenting with --notify in its own task)
//   → not delivered either: not back to its author, not to the closed session (PLG-229 — the feed
//   said «открытого запуска на задаче нет» while the author's run was open).
// An agent the relay never ran (started by hand) gets its comments as upstream.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TasksApiStore, TasksDomain } from "../domain";
import { readRelayConfig } from "./config";
import type { RelayRun, RelayState } from "./state";
import { chainTimeZone, clock, dayKey } from "./time";

type PaseoApi = PluginHandlerContext["paseo"];

export type CommentRoute =
  | { kind: "upstream" }
  // The addressee's run is closed; the task's open run has an agent at work: it gets the comment.
  | { kind: "redirect"; agentId: string; closed: RelayRun; to: RelayRun & { agentId: string } }
  // The addressee's run is closed and nobody of the relay works on the task: not delivered.
  | { kind: "hold"; agentId: string; closed: RelayRun }
  // The addressee's run is closed and the only one at work on the task is the author: not delivered (PLG-229).
  | { kind: "own"; agentId: string; closed: RelayRun; author: RelayRun & { agentId: string } };

/**
 * Pure: where a notified comment goes. `target` is the agent upstream would wake, `targetRuns` the
 * relay's runs of that agent (any task, any role), `openOnTask` the relay's open runs on the task,
 * `authorAgentId` the agent who writes the comment, if an agent does.
 */
export function routeComment(target: string | null, targetRuns: readonly RelayRun[], openOnTask: readonly RelayRun[], authorAgentId: string | null = null): CommentRoute {
  if (!target) return { kind: "upstream" };
  const closed = closedRunOf(target, targetRuns);
  if (!closed) return { kind: "upstream" };
  const atWork = openOnTask
    .filter((r): r is RelayRun & { agentId: string } => r.endedAt === null && Boolean(r.agentId) && r.agentId !== target)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  // Not back to its own author (the agent at work commenting with --notify).
  const to = atWork.filter((r) => r.agentId !== authorAgentId).at(-1);
  if (to) return { kind: "redirect", agentId: target, closed, to };
  const author = authorAgentId ? atWork.filter((r) => r.agentId === authorAgentId).at(-1) : undefined;
  return author ? { kind: "own", agentId: target, closed, author } : { kind: "hold", agentId: target, closed };
}

/**
 * Pure: the latest closed run of `agentId` when the agent is a session of closed runs of the relay only.
 * null when the relay never ran it (started by hand) or it is at work in an open run (the executor
 * waiting for its lead, a product on its question). Shared with the silence nudge (nudge-route.ts).
 */
export function closedRunOf(agentId: string, runs: readonly RelayRun[]): RelayRun | null {
  const own = runs.filter((r) => r.agentId === agentId);
  if (own.length === 0 || own.some((r) => r.endedAt === null)) return null;
  return [...own].sort((a, b) => (a.endedAt ?? "").localeCompare(b.endedAt ?? "")).at(-1)!;
}

/** «10:21» today, «2026-12-27 10:21» before. */
export function closedAt(endedAt: string, tz: string, now = Date.now()): string {
  return dayKey(endedAt, tz) === dayKey(now, tz) ? clock(endedAt, tz) : `${dayKey(endedAt, tz)} ${clock(endedAt, tz)}`;
}

// Upstream's text (deliverCommentToLatestAgent), so the agent reads a redirected comment the same way.
export function commentPrompt(taskKey: string, authorName: string, body: string): string {
  return (
    `New comment on task ${taskKey} from ${authorName}: ${body}\n\n` +
    "Treat this as updated context for your work on this task; " +
    `reply via \`paseo-tasks comment ${taskKey} --body "..."\` when relevant.`
  );
}

export const ROLE: Record<string, string> = { executor: "исполнитель", reviewer: "проверяющий", handoff: "передающий", product: "продакт", director: "директор" };

type CreateCommentInput = Parameters<TasksDomain["createComment"]>[0];
type CreateCommentResult = Awaited<ReturnType<TasksDomain["createComment"]>>;

export interface CommentGuardDeps {
  store: TasksApiStore;
  domain: TasksDomain;
  state: RelayState;
  getPaseo: () => PaseoApi | null;
  log: (message: string) => void;
}

/**
 * PLG-235: the agent a notified comment is the answer for — `paseo-tasks comment --notify --to-agent <id>`. The
 * Telegram plugin passes the session that sent the owner the message (`send`, `batch`, `send --device`); upstream
 * would wake the author of the task's latest agent comment instead (29.12 DST-63: the director's 14:00 pass woke on
 * the answer to the question of the 19:00 one; 30.12 FVP-39: the director on the answer to the executor's
 * «подключи телефон»).
 */
export function askerOf(input: unknown): string | null {
  const id = (input as { toAgentId?: unknown } | null)?.toAgentId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/** Pure: an agent from `refresh()` is alive when it is there, not archived and not closed. */
export function isAliveAgent(found: { agent?: { archivedAt?: string | null; status?: string | null } | null } | null | undefined): boolean {
  const agent = found?.agent;
  return Boolean(agent) && !agent!.archivedAt && agent!.status !== "closed";
}

async function askerAlive(paseo: PaseoApi | null, agentId: string): Promise<boolean> {
  if (!paseo) return false;
  try {
    return isAliveAgent((await paseo.agents.ref(agentId).refresh()) as never);
  } catch {
    return false; // unknown agent: gone
  }
}

/** Wraps `domain.createComment`; returns the unwrap. Off without a live, enabled chain in relay.json. */
export function guardCommentDelivery(deps: CommentGuardDeps): () => void {
  const target = deps.domain as unknown as { createComment: TasksDomain["createComment"] };
  const original = target.createComment;
  const guarded = async function guardedCreateComment(this: unknown, input: CreateCommentInput, paseoOverride?: PaseoApi | null): Promise<CreateCommentResult> {
    const call = (patch: Partial<CreateCommentInput>) => original.call(this ?? deps.domain, { ...input, ...patch }, paseoOverride);
    if (!input.notify) return call({});
    // PLG-235: the agent that asked gets the answer while it is alive; gone — the comment goes as before (one agent).
    const asker = askerOf(input);
    const alive = asker ? await askerAlive(paseoOverride ?? deps.getPaseo(), asker) : false;
    const decided = routeOf(deps, input.taskId, input.threadId ?? null, alive ? asker : null);
    if (asker && !alive) {
      const task = deps.store.tasks.getTask(input.taskId);
      const text = `${task?.key ?? input.taskId}: отправившая сессия ${asker} закрыта — ответ разбудит одного агента по обычному правилу.`;
      const chainId = decided?.route.closed.chainId ?? liveChainId(deps);
      if (chainId) deps.state.addEvent({ chainId, taskId: input.taskId, taskKey: task?.key ?? null, type: "note", text });
      deps.log(text);
    }
    if (!decided) {
      if (!asker || !alive) return call({});
      // The asker is alive and the relay has nothing against it (not a relay run, or at work in an open one).
      const result = await call({ notify: false });
      return deliverTo(deps, result, asker, paseoOverride, input.awaitDelivery, null);
    }
    const { route, taskKey, tz } = decided;
    const result = await call({ notify: false });
    const comment = result.comment;
    const author = comment.authorName;
    const when = closedAt(route.closed.endedAt!, tz);
    const role = ROLE[route.closed.role] ?? route.closed.role;
    if (route.kind === "hold") {
      const text = `${taskKey}: комментарий от ${author} не передан агенту ${route.agentId} — его запуск (${role}) закрыт в ${when}, а открытого запуска на задаче нет. Задачу ведёт эстафета: в работу её возьмёт очередь.`;
      deps.state.addEvent({ chainId: route.closed.chainId, taskId: comment.taskId, taskKey, type: "note", text });
      deps.log(`[${route.closed.chainId}] ${text}`);
      return result;
    }
    if (route.kind === "own") {
      const text = `${taskKey}: комментарий от ${author} — автор сам работает на задаче (${ROLE[route.author.role] ?? route.author.role}, открытый запуск); самому себе и агенту ${route.agentId} закрытого запуска (${role}, ${when}) он не передаётся.`;
      deps.state.addEvent({ chainId: route.author.chainId, taskId: comment.taskId, taskKey, type: "note", text });
      deps.log(`[${route.author.chainId}] ${text}`);
      return result;
    }
    return deliverTo(deps, result, route.to.agentId, paseoOverride, input.awaitDelivery, (notified) => ({
      chainId: route.to.chainId,
      text: notified
        ? `${taskKey}: комментарий от ${author} передан агенту ${route.to.agentId}, который сейчас работает на задаче (${ROLE[route.to.role] ?? route.to.role}), а не агенту ${route.agentId} закрытого запуска (${role}, ${when}).`
        : `${taskKey}: комментарий от ${author} не доставлен агенту ${route.to.agentId} (${ROLE[route.to.role] ?? route.to.role}); агенту ${route.agentId} закрытого запуска он не передан.`,
    }));
  };
  target.createComment = guarded as TasksDomain["createComment"];
  return () => {
    if (target.createComment === guarded) target.createComment = original;
  };
}

/** The comment is written (without notify): hand it to `agentId` as upstream would, and set its notifiedCount. */
async function deliverTo(
  deps: CommentGuardDeps,
  result: CreateCommentResult,
  agentId: string,
  paseoOverride: PaseoApi | null | undefined,
  awaitDelivery: boolean | undefined,
  note: ((notified: number) => { chainId: string; text: string }) | null,
): Promise<CreateCommentResult> {
  const comment = result.comment;
  const taskKey = deps.store.tasks.getTask(comment.taskId)?.key ?? comment.taskId;
  const deliver = async (): Promise<CreateCommentResult> => {
    const paseo = paseoOverride ?? deps.getPaseo();
    let notified = 0;
    try {
      if (paseo) {
        await paseo.agents.ref(agentId).send(commentPrompt(taskKey, comment.authorName, comment.body));
        notified = 1;
      }
    } catch (error) {
      console.warn(`Tasks relay: comment ${comment.id} not delivered to ${agentId}:`, error);
    }
    if (note) {
      const { chainId, text } = note(notified);
      deps.state.addEvent({ chainId, taskId: comment.taskId, taskKey, type: "note", text });
      deps.log(`[${chainId}] ${text}`);
    } else if (!notified) {
      deps.log(`${taskKey}: комментарий от ${comment.authorName} не доставлен отправившей сессии ${agentId}.`);
    }
    const updated = deps.store.transaction(() => deps.store.tasks.updateComment(comment.id, { notifiedCount: notified }));
    return { ...result, comment: updated };
  };
  if (awaitDelivery) return deliver();
  void deliver().catch((error) => console.warn(`Tasks relay: comment ${comment.id}:`, error));
  return result;
}

function liveChainId(deps: CommentGuardDeps): string | null {
  const loaded = readRelayConfig(deps.store.dataDir);
  if (loaded.status !== "ok") return null;
  return loaded.config.chains.find((c) => c.enabled && c.mode === "live")?.id ?? null;
}

// The agent upstream would wake — as deliverCommentToLatestAgent picks it: the author of the
// latest agent comment, else the newest attached thread; the asker instead when it is given (PLG-235) — and where
// it should go instead.
function routeOf(deps: CommentGuardDeps, taskId: string, authorAgentId: string | null, asker: string | null = null): { route: Exclude<CommentRoute, { kind: "upstream" }>; taskKey: string; tz: string } | null {
  const loaded = readRelayConfig(deps.store.dataDir);
  if (loaded.status !== "ok") return null;
  const live = loaded.config.chains.filter((c) => c.enabled && c.mode === "live");
  if (live.length === 0) return null;
  const task = deps.store.tasks.getTask(taskId);
  if (!task) return null;
  const addressee = asker ?? deps.store.tasks.getLatestAgentComment(taskId, "")?.threadId ?? deps.store.tasks.listTaskThreads(taskId)[0]?.threadId ?? null;
  if (!addressee) return null;
  const route = routeComment(addressee, deps.state.listRunsOfAgent(addressee), deps.state.listOpenRuns().filter((r) => r.taskId === taskId), authorAgentId);
  if (route.kind === "upstream") return null;
  // The closed run's chain must be live: a dry run only writes what it would do.
  const chain = live.find((c) => c.id === route.closed.chainId);
  if (!chain) return null;
  return { route, taskKey: task.key, tz: chainTimeZone(chain) };
}
