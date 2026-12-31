// Relay entry point (design/README.md §19, §21). Connected from index.server.ts
// with one import, one start call and one stop call; nothing else upstream changes.
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { TasksApiStore, TasksDomain } from "../domain";
import { act, cleanReviewCopy, headOfRun, runFile } from "./act";
import { isOwnerComment } from "./decide";
import { upperAnswers } from "./ladder";
import { flushOutbox, NOTIFY_QUEUED, type Channel } from "./outbox";
import { notifyRoute, readRelayConfig, labelName, type RelayConfig } from "./config";
import { resolveBoard } from "./board";
import { continuationsOf, failedTurnSettlesAt, keptForContinuation } from "./continuation";
import { openRelayConfig, registerActiveRelay, relayStatus, setRelayPaused, type PassSummary } from "./control";
import { relayEventsRpc, relayOpenConfigRpc, relaySetPausedRpc, relayStatusRpc, relayWaitsRpc } from "../../shared/relay-contract";
import { boardWaits } from "../fork/wait-until";
import { boardBlocks, settleBlocks, watchBlocks } from "../fork/deps";
import { taskBlocksRpc } from "../../shared/blocks-contract";
import { relayEventsPage } from "./feed";
import { decide } from "./decide";
import { guardCommentDelivery } from "./comment-route";
import { markUnansweredComments } from "./unanswered";
import { guardSilenceNudge } from "./nudge-route";
import { adoptOrphanRuns, buildSnapshot, chainProjects, confirmRunAgents, loadLiveAgents } from "./snapshot";
import { createRelayState, type RelayState, type TurnOutcome } from "./state";
import { buildQuotaSnapshot, readPaseoUsageList, writeQuotaFile, zerosubInstall } from "./quota";
import { readZerosubFiles } from "../zerosub-usage";
import { startArchive } from "../fork/archive";
import { createMergeRunner, registerMergeRunner } from "../fork/merge-close";
import { mergeCloseCheckRpc, mergeCloseRpc } from "../../shared/merge-contract";
import { guardLeaseWait, startLeaseWatch, type ReleaseLease } from "../fork/leases";

type PaseoApi = PluginHandlerContext["paseo"];

// Waits until a time due within this are woken for at their time; later ones by the interval pass
// (a timer can not be set further than ~24 days anyway).
const WAIT_WAKE_WINDOW_MS = 20 * 60_000;

export interface RelayDeps {
  store: TasksApiStore;
  domain: TasksDomain;
  getPaseo: () => PaseoApi | null;
  ensurePaseo?: () => Promise<void>;
  intervalMs?: number;
  debounceMs?: number;
  now?: () => number;
  runCommand?: (command: string, args: string[]) => Promise<void>;
  log?: (message: string) => void;
  // false: no archive timer (tests of the relay alone).
  archive?: boolean;
  // The lease base of `agent-lease` (PLG-199, server/fork/leases.ts): path (default `leaseDbPath()`), the release, the poll.
  leases?: { path?: string | null; release?: ReleaseLease; intervalMs?: number };
}

export interface RelayHandle {
  state: RelayState;
  // Debounced: a burst of edits becomes one reconcile.
  schedule(delayMs?: number): void;
  // Runs one reconcile now (after any running one) and resolves when it is done.
  reconcileNow(): Promise<void>;
  // Resolves when the reconcile running now, and those queued after it, are done; starts none. For tests that
  // let a timer start a pass and wait for its end, not for a time (PLG-219).
  settled(): Promise<void>;
  stop(): void;
}

// Task changes from the UI, CLI and MCP all go through these domain methods.
export const WATCHED_DOMAIN_METHODS = [
  "updateTask",
  "boardMove",
  "createTask",
  "createComment",
  "moveTaskToProject",
  "answerWaiting",
  "deleteTask",
  "delegate",
  "taskThreadsAttach",
  "taskThreadsDetach",
] as const;

// Calls the original, returns its result (or throws its error) unchanged, and only queues a reconcile.
export function watchDomain(domain: TasksDomain, onChange: () => void): () => void {
  const target = domain as unknown as Record<string, unknown>;
  const originals = new Map<string, unknown>();
  for (const name of WATCHED_DOMAIN_METHODS) {
    const original = target[name];
    if (typeof original !== "function") continue;
    originals.set(name, original);
    target[name] = function watched(this: unknown, ...args: unknown[]) {
      let result: unknown;
      try {
        result = (original as (...a: unknown[]) => unknown).apply(this ?? domain, args);
      } catch (error) {
        onChange();
        throw error;
      }
      if (result && typeof (result as Promise<unknown>).then === "function") {
        (result as Promise<unknown>).then(onChange, onChange);
      } else {
        onChange();
      }
      return result;
    };
  }
  return () => {
    for (const [name, original] of originals) target[name] = original;
  };
}

// The turn-end event can come without the final text (seen live: the handoff's
// «Первой:» line was missing). Read the tail of the agent timeline instead.
async function fetchLastAssistantText(paseo: PaseoApi, agentId: string): Promise<string | null> {
  try {
    const timeline = (paseo.agents.ref(agentId) as unknown as { timeline?: { refetch?: (o: object) => Promise<{ entries?: { item?: unknown }[] }> } }).timeline;
    if (!timeline?.refetch) return null;
    const page = await timeline.refetch({ direction: "tail", limit: 40, projection: "projected" });
    return lastAssistantText((page.entries ?? []).map((e) => e.item));
  } catch {
    return null;
  }
}

function lastAssistantText(timeline: readonly unknown[]): string | null {
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i] as { type?: string; text?: string };
    if (item?.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) return item.text.trim();
  }
  return null;
}

export function startRelay(server: Pick<PluginServerContext, "on"> & Partial<Pick<PluginServerContext, "handle">>, deps: RelayDeps): RelayHandle {
  const state = createRelayState(deps.store.db);
  const now = deps.now ?? Date.now;
  // The relay starts with the daemon: a run opened before this whose agent is gone was closed with it (PLG-140).
  const startedAt = new Date(now()).toISOString();
  // The agents of open runs alive on the first pass after this start (restart.ts): one alive then and
  // gone later closed while the relay ran — a reload of the plugin restarts the relay, not the agents.
  let aliveAtStart: Set<string> | null = null;
  const log = deps.log ?? ((message: string) => console.info(`Tasks relay: ${message}`));
  const debounceMs = deps.debounceMs ?? 3_000;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> = Promise.resolve();
  let lastConfigError: string | null = null;
  let followUps = 0;
  const summaries = new Map<string, PassSummary>();

  // The channel's route (relay.json `notify`, else notifyCommand); "queued" for exit code 3
  // (paseo-telegram: no confirmation yet, goes out by itself).
  const sendNotice = async (config: RelayConfig, taskKey: string, text: string, channel: Channel): Promise<"sent" | "queued"> => {
    const route = notifyRoute(config, channel);
    if (!route) throw new Error(`нет маршрута уведомлений для ${channel} (notify.${channel} или notifyCommand)`);
    const [command, ...args] = route.command.map((part) => part.replaceAll("{taskKey}", taskKey).replaceAll("{message}", text));
    try {
      if (deps.runCommand) await deps.runCommand(command!, args);
      else await runFile(command!, args);
      return "sent";
    } catch (error) {
      if ((error as { exitCode?: number | null }).exitCode === NOTIFY_QUEUED) return "queued";
      throw error;
    }
  };
  let wakeAt: number | null = null;

  const reconcile = async (): Promise<boolean> => {
    if (stopped) return false;
    wakeAt = null;
    const loaded = readRelayConfig(deps.store.dataDir);
    if (loaded.status === "missing") return false;
    if (loaded.status === "invalid") {
      if (loaded.error !== lastConfigError) console.error(`Tasks relay: relay.json ignored, relay paused — ${loaded.error}`);
      lastConfigError = loaded.error;
      return false;
    }
    lastConfigError = null;
    const config = loaded.config;
    let paseo = deps.getPaseo();
    if (!paseo && deps.ensurePaseo) {
      await deps.ensurePaseo().catch(() => {});
      paseo = deps.getPaseo();
    }
    if (!paseo) return false;
    adoptOrphanRuns(deps.store, state);
    // Waits for other tasks (§7 rule 3, §15): a change the watch missed is settled on the pass.
    try {
      settleBlocks(deps.store, deps.domain, now());
    } catch (error) {
      log(`зависимости не сверены: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Read before the clean-up below: a copy a continuation works in is not left over (PLG-95).
    const live = await loadLiveAgents(paseo);
    // Reviewer copies left by runs that ended without the usual archive (launch error, restart).
    // A reviewer stopped on its account's limit keeps its copy a while: ZeroSub may carry the check
    // on there, and the continuation's run takes the copy over (PLG-95). Once a continuation is
    // there, the copy stays however late the pass comes (a slow pass, a restart of the daemon):
    // the decider gives the continuation its run, and the copy goes with it.
    for (const run of state.listLeftoverReviewCopies()) {
      if (keptForContinuation(run, now()) || continuationsOf(live, run.agentId).length > 0) continue;
      if (run.workspaceId) await paseo.workspaces.archive(run.workspaceId).catch(() => null);
      await cleanReviewCopy(state, run);
    }
    for (const run of state.listOpenRuns()) {
      if (run.agentId && run.lastTurn === "completed" && !run.lastMessage) {
        const text = await fetchLastAssistantText(paseo, run.agentId);
        if (text) state.setLastMessage(run.agentId, text);
      }
    }
    // Every provider's quota, for reports and `paseo-tasks relay quota` (PLG-81). Never stops the pass.
    await writeQuota(paseo).catch((error: unknown) => log(`quota.json не записан: ${error instanceof Error ? error.message : String(error)}`));
    const runAgents = state.listOpenRuns().map((r) => r.agentId).filter((id): id is string => Boolean(id));
    await confirmRunAgents(paseo, live, runAgents);
    aliveAtStart ??= new Set(runAgents.filter((id) => live.has(id)));
    let changed = false;
    for (const listed of config.chains) {
      if (!listed.enabled) continue;
      const { chain, unlinked } = resolveBoard(deps.store, listed);
      for (const project of unlinked) askToLink(config, chain.id, project);
      const at = now();
      for (const project of chainProjects(deps.store, chain)) {
        if (project.autoStartPresetId && state.once(`autostart-warning:${chain.id}:${project.id}:${project.autoStartPresetId}`)) {
          log(`[${chain.id}] у проекта ${project.prefix} включён автозапуск по Todo — в проектах цепочки его нужно выключить (его запуски считаются работающими).`);
        }
      }
      const snapshot = await buildSnapshot({ store: deps.store, state, config, chain, live, now: at, gitHead: (run) => headOfRun(paseo!, run), relayStartedAt: startedAt, aliveAtRelayStart: aliveAtStart });
      const actions = decide(snapshot);
      // A wait until a time due before the next interval pass (PLG-35): look again right then.
      const nextWait = Math.min(...snapshot.tasks.map((t) => (t.wait ? Date.parse(t.wait.until) : Infinity)).filter((t) => t > at));
      if (Number.isFinite(nextWait) && nextWait - at <= WAIT_WAKE_WINDOW_MS) wakeAt = wakeAt === null ? nextWait + 1_000 : Math.min(wakeAt, nextWait + 1_000);
      // A failed turn (any role) the decider holds for ZeroSub's carry-on in the same agent (PLG-212, PLG-234): look
      // again right after the wait — a session that really stopped is closed then, not on the 15-min pass.
      for (const run of state.listOpenRuns()) {
        const settles = run.chainId === chain.id ? failedTurnSettlesAt(run) : null;
        if (settles !== null && settles > at) wakeAt = wakeAt === null ? settles + 1_000 : Math.min(wakeAt, settles + 1_000);
      }
      const summary = actions.find((a): a is Extract<typeof a, { kind: "summary" }> => a.kind === "summary");
      if (summary) summaries.set(chain.id, { ...summary, at: new Date(at).toISOString() });
      await act(actions, { store: deps.store, domain: deps.domain, paseo, state, config, chain, snapshot, now: at, runCommand: deps.runCommand, log: (m) => log(`[${chain.id}] ${m}`) });
      if (chain.mode === "live") {
        const nextFlush = await flushOutbox({
          db: deps.store.db,
          chainId: chain.id,
          now: now(),
          passAt: at,
          send: (taskKey, text, channel) => sendNotice(config, taskKey, text, channel),
          batched: (channel) => notifyRoute(config, channel)?.batch ?? true,
          ownerAnsweredSince: (taskKey, since) => {
            const task = deps.store.tasks.getTaskByKey(taskKey);
            if (task && deps.store.tasks.listComments(task.id).some((c) => c.createdAt > since && isOwnerComment({ ...c, threadId: c.threadId ?? null }))) return true;
            // A batched answer («KEY: да») lands in the task of the batch's first key;
            // the director's and the product's answers count too (PLG-49).
            const view = snapshot.tasks.find((t) => t.key.toUpperCase() === taskKey.toUpperCase());
            return Boolean(view && upperAnswers(config, snapshot.tasks, view, since, "answer").length > 0);
          },
          event: (text, taskKey, type) => {
            const task = taskKey ? deps.store.tasks.getTaskByKey(taskKey) : undefined;
            state.addEvent({ chainId: chain.id, taskId: task?.id ?? null, taskKey, type, text });
            log(`[${chain.id}] ${text}`);
          },
        });
        if (nextFlush !== null) wakeAt = wakeAt === null ? nextFlush : Math.min(wakeAt, nextFlush);
      }
      if (chain.mode === "live" && actions.some((a) => a.kind !== "journal" && a.kind !== "notify" && a.kind !== "send" && a.kind !== "comment" && a.kind !== "archiveCard" && a.kind !== "summary")) changed = true;
    }
    return changed;
  };

  const writeQuota = async (paseo: PaseoApi): Promise<void> => {
    const at = now();
    const [zerosub, others] = await Promise.all([readZerosubFiles(), readPaseoUsageList(paseo)]);
    await writeQuotaFile(deps.store.dataDir, buildQuotaSnapshot({ now: at, zerosub, install: zerosubInstall(), others }));
  };

  // A board project without a Paseo project cannot run agents: one event and one owner task.
  const askToLink = (config: RelayConfig, chainId: string, project: { id: string; prefix: string; name: string }) => {
    if (!state.once(`unlinked:${project.id}`)) return;
    const owner = labelName(config, "owner");
    let label = deps.store.tasks.listLabels(project.id).find((l) => l.name === owner);
    if (!label) label = deps.store.tasks.createLabel({ projectId: project.id, name: owner, color: "gray" });
    const created = deps.domain.createTask({
      projectId: project.id,
      title: `Привязать проект ${project.prefix} к Paseo-проекту`,
      description: `Проект доски ${project.prefix} («${project.name}») не привязан к проекту Paseo, поэтому эстафета не может запускать в нём агентов. Привяжите его: Manage → Projects или \`paseo-tasks project update ${project.prefix} --link-project <prj_…>\`. До привязки его задачи эстафета не берёт.`,
      status: "todo",
      labelIds: [label.id],
    });
    const key = created.ok ? created.task.key : null;
    const text = `${project.prefix}: проект не привязан к Paseo — эстафета его не берёт; задача владельцу ${key ?? "(не создана)"}.`;
    state.addEvent({ chainId, taskId: created.ok ? created.task.id : null, taskKey: key, type: "note", text });
    log(`[${chainId}] ${text}`);
  };

  const runOnce = (): Promise<void> => {
    running = running
      .then(reconcile)
      .then((changed) => {
        // Facts changed (a run closed, a launch, a status): look again soon, a bounded number of times.
        if (wakeAt !== null && !stopped) {
          const delay = Math.max(1_000, wakeAt - now());
          if (!timer) timer = setTimeout(() => {
            timer = null;
            void runOnce();
          }, delay);
        }
        if (changed && followUps < 5) {
          followUps += 1;
          schedule();
        } else if (!changed) {
          followUps = 0;
        }
      })
      .catch((error) => console.error("Tasks relay: reconcile failed:", error));
    return running;
  };

  function schedule(delayMs = debounceMs) {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void runOnce();
    }, delayMs);
  }

  // A comment wakes only an agent the relay runs (PLG-111, §19i); installed first, so the watch wraps it.
  const unguard = guardCommentDelivery({ store: deps.store, domain: deps.domain, state, getPaseo: deps.getPaseo, log });
  // A comment nobody got on a task no live chain carries goes to Needs you (PLG-24, §19l); wraps the guard above.
  const unmarkUnanswered = markUnansweredComments({ store: deps.store, domain: deps.domain, state, log });
  // The silence nudge reaches only an agent the relay runs (PLG-112, §19j).
  const unguardNudge = guardSilenceNudge({ store: deps.store, state, log });
  // A task whose agent waits in a lease queue is not silent (PLG-199): wraps the guard above.
  const unguardLeaseWait = guardLeaseWait({ store: deps.store, state, log, path: deps.leases?.path, now });
  // The lease journal into the feed, quiet reasons, leases of agents gone (PLG-199).
  const leases = startLeaseWatch({ store: deps.store, state, log, getPaseo: deps.getPaseo, now, path: deps.leases?.path, release: deps.leases?.release, intervalMs: deps.leases?.intervalMs });
  // Waits for other tasks (PLG-157, §15): settled after every change of a task, relay.json or not;
  // installed before the relay's watch, so a reconcile sees the settled board.
  const unwatchBlocks = watchBlocks(deps.store, deps.domain, log);
  const unwatch = watchDomain(deps.domain, () => schedule());
  const unsubscribe = [
    server.on("agent.turn_ended", ({ agent, outcome, timeline }) => {
      const error = outcome.kind === "failed" ? outcome.error.message : null;
      state.recordTurnEnded(agent.id, outcome.kind as TurnOutcome, error, lastAssistantText(timeline ?? []));
      schedule();
    }),
    server.on("agent.turn_started", () => schedule()),
    server.on("agent.permission_requested", () => schedule()),
    server.on("agent.permission_resolved", () => schedule()),
    server.on("agent.closed", async ({ agent }) => {
      schedule();
      await leases.releaseAgent(agent.id, "агент завершился (agent.closed)");
    }),
    server.on("agent.archived", async ({ agent }) => {
      schedule();
      await leases.releaseAgent(agent.id, "агент архивирован (agent.archived)");
    }),
    server.on("agent.created", () => schedule()),
  ];
  // Board button (fork, FORK.md): status and pause go through the same code as the CLI.
  server.handle?.(relayStatusRpc, () => relayStatus(deps.store));
  server.handle?.(relaySetPausedRpc, ({ paused }) => setRelayPaused(deps.store, paused, "владелец, кнопка"));
  server.handle?.(relayOpenConfigRpc, () => openRelayConfig(deps.store));
  // Event feed behind the relay badge (PLG-83): the rows of `paseo-tasks relay events`.
  server.handle?.(relayEventsRpc, (input) => relayEventsPage(deps.store, input, now(), state));
  // Waits until a time for the board's mark (PLG-35).
  server.handle?.(relayWaitsRpc, () => ({ waits: boardWaits(deps.store, state.listWaits()) }));
  // Waits for other tasks for the board's mark (PLG-157).
  server.handle?.(taskBlocksRpc, () => ({ blocks: boardBlocks(deps.store) }));
  registerActiveRelay({ state, summaries, schedule: (delay) => schedule(delay) });
  // «Влить и закрыть» in the card and `paseo-tasks relay merge` (PLG-161): one merge at a time, relay.json or not.
  const merges = createMergeRunner({ store: deps.store, domain: deps.domain, getPaseo: deps.getPaseo, ensurePaseo: deps.ensurePaseo, log });
  registerMergeRunner(merges);
  server.handle?.(mergeCloseCheckRpc, ({ taskId }) => merges.check(taskId));
  server.handle?.(mergeCloseRpc, ({ taskId }) => {
    const started = merges.start(taskId, "кнопка в карточке");
    return started.started ? { started: true, error: null } : { started: false, error: started.error };
  });
  const interval = setInterval(() => schedule(0), deps.intervalMs ?? 15 * 60_000);
  // The archive of closed tasks and their workspaces (PLG-159, §17): its own timer, relay.json `archive`.
  const stopArchive = deps.archive === false ? () => {} : startArchive({ store: deps.store, getPaseo: deps.getPaseo, ensurePaseo: deps.ensurePaseo, state, now, log: (m) => log(m) });
  schedule(5_000);

  return {
    state,
    schedule,
    reconcileNow: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      return runOnce();
    },
    settled: () => running,
    stop() {
      stopped = true;
      registerActiveRelay(null);
      registerMergeRunner(null);
      if (timer) clearTimeout(timer);
      clearInterval(interval);
      stopArchive();
      unwatch();
      unwatchBlocks();
      unmarkUnanswered();
      unguard();
      unguardNudge();
      unguardLeaseWait();
      leases.stop();
      for (const off of unsubscribe) {
        if (typeof off === "function") off();
      }
    },
  };
}
