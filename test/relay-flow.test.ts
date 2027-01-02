// Fork tests (FORK.md): the relay end to end on a real SQLite store with a
// fake Paseo daemon (design/README.md §20). Upstream test files stay untouched.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiStore, createDomainHandlers, NUDGE_MESSAGE, sweepStoppedTasks, type TasksApiStore, type TasksDomain } from "../server/domain";
import { startRelay, watchDomain, type RelayHandle } from "../server/relay";
import { RELAY_AUTHOR } from "../server/relay/act";
import { wasNoWork } from "../server/relay/decide";
import { FAILED_TURN_SETTLE_MS } from "../server/relay/continuation";
import { leadRunReason } from "../server/relay/ladder";
import { flushOutbox, initOutbox, putNotice } from "../server/relay/outbox";
import { confirmRunAgents, loadLiveAgents } from "../server/relay/snapshot";
import { openTasksDatabase } from "../server/sqlite";
import { runTasksCli } from "../server/cli-runner";

type Agent = {
  id: string;
  status: string;
  provider: string;
  workspaceId: string;
  updatedAt: string;
  archivedAt: string | null;
  pendingPermissions: { id: string; name?: string; input?: Record<string, unknown> }[];
  // As the daemon's agent: the labels (PLG-94 reads ZeroSub's) and what the last turn did.
  labels?: Record<string, string>;
  createdAt?: string;
  lastError?: string | null;
  title?: string | null;
};

function fakePaseo(root: string) {
  const agents = new Map<string, Agent>();
  const workspaces = new Map<string, { kind: string; dir: string; title?: string }>();
  const created: { agentId: string; workspaceId: string; prompt: string; provider: string }[] = [];
  const sent: [string, string][] = [];
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const timelines = new Map<string, string>();
  let n = 0;
  const handle = (id: string) => ({
    id,
    refresh: async () => {
      const ws = workspaces.get(id);
      // As the daemon (WorkspaceDescriptorPayloadSchema): `name` is the title when one is set, `title` the
      // raw title, `worktreeSlug` the basename of a Paseo worktree's folder (PLG-68 review round 1).
      return ws
        ? { id, workspaceDirectory: ws.dir, projectRootPath: root, workspaceKind: ws.kind, name: ws.title ?? basename(ws.dir), title: ws.title ?? null, ...(ws.kind === "worktree" ? { worktreeSlug: basename(ws.dir) } : {}), archivingAt: null, status: "active" }
        : null;
    },
    agents: {
      create: async (options: { prompt: string; config: { provider: string } }) => {
        // As the daemon: no agent in a folder that is not on disk (PLG-68).
        const ws = workspaces.get(id);
        if (ws && !existsSync(ws.dir)) throw new Error(`Working directory does not exist or is not a directory: ${ws.dir}`);
        n += 1;
        const agentId = `agent-${n}`;
        agents.set(agentId, { id: agentId, status: "running", provider: options.config.provider.split("/")[0]!, workspaceId: id, updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
        created.push({ agentId, workspaceId: id, prompt: options.prompt, provider: options.config.provider });
        return { id: agentId, timeline: { append: async () => ({}) } };
      },
    },
  });
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "prj_demo", projectDisplayName: "Demo", projectRootPath: root, projectKind: "directory" }] }) },
    workspaces: {
      create: async (options?: { source?: { kind: string; path?: string } }) => {
        n += 1;
        const id = `ws-${n}`;
        workspaces.set(id, { kind: "directory", dir: options?.source?.path ?? root });
        return handle(id);
      },
      ref: (id: string) => handle(id),
      archive: async (id: string) => {
        archivedWorkspaces.push(id);
        return { requestId: "r", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
      },
    },
    agents: {
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (agents.has(id) ? { agent: agents.get(id) } : null),
        timeline: {
          refetch: async () => ({ entries: timelines.has(id) ? [{ item: { type: "assistant_message", text: timelines.get(id) } }] : [] }),
        },
        send: async (text: string) => void sent.push([id, text]),
        archive: async () => {
          const agent = agents.get(id);
          if (agent) agent.archivedAt = new Date().toISOString();
          archivedAgents.push(id);
          return { archivedAt: new Date().toISOString() };
        },
      }),
    },
    providers: {},
  };
  return { paseo, agents, workspaces, created, sent, archivedAgents, archivedWorkspaces, timelines };
}

function fakeServer(getPaseo: () => unknown) {
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const rpcs = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  return {
    handle(contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) {
      rpcs.set(contract.name, fn);
    },
    call: (name: string, input: unknown = {}) => rpcs.get(name)!(input, { paseo: getPaseo() }),
    on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      return () => handlers.set(name, (handlers.get(name) ?? []).filter((h) => h !== handler));
    },
    async fire(name: string, event: unknown) {
      for (const handler of handlers.get(name) ?? []) await handler(event, { paseo: getPaseo() });
    },
    count: (name: string) => (handlers.get(name) ?? []).length,
  };
}

describe("relay flow", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let fake: ReturnType<typeof fakePaseo>;
  let server: ReturnType<typeof fakeServer>;
  let relay: RelayHandle | null;
  let notices: string[][];
  let previousHome: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-relay-"));
    previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = tempDir;
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
    fake = fakePaseo(tempDir);
    server = fakeServer(() => fake.paseo);
    notices = [];
    relay = null;
  });

  afterEach(async () => {
    relay?.stop();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const preset = (name: string, providerId: string) =>
    domain.createPreset({ name, providerId, modelId: providerId === "codex" ? "gpt-6" : "claude-opus-5-5", reasoningLevel: "high", permissionMode: "auto" }).preset;

  function board() {
    const project = domain.createProject({ name: "Factory", prefix: "PLG", color: "blue", linkedBbProjectId: "prj_demo" }).project;
    const make = (title: string, status: "todo" | "on_hold" | "in_review" | "backlog" = "todo", priority: "none" | "high" = "none") => {
      const created = domain.createTask({ projectId: project.id, title, status, priority });
      if (!created.ok) throw new Error("task");
      return created.task;
    };
    const home = make("Home", "backlog");
    preset("Dev", "claude");
    preset("Review Codex", "codex");
    preset("Handoff", "claude");
    return { project, home, make };
  }

  async function writeConfig(chain: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
    await writeFile(
      join(tempDir, "relay.json"),
      `// relay settings\n${JSON.stringify({
        version: 1,
        notifyCommand: ["notify", "{taskKey}", "{message}"],
        ...top,
        chains: [
          {
            id: "factory",
            mode: "live",
            projects: ["PLG"],
            homeTask: "PLG-1",
            handoff: { preset: "Handoff" },
            executors: { PLG: { preset: "Dev", reviewPresets: ["Review Codex"] } },
            ...chain,
          },
        ],
      })}`,
    );
  }

  function start(extra: { now?: () => number } = {}) {
    relay = startRelay(server as never, {
      store,
      domain,
      getPaseo: () => fake.paseo as never,
      intervalMs: 3_600_000,
      debounceMs: 3_600_000,
      runCommand: async (command, args) => void notices.push([command, ...args]),
      log: () => {},
      ...extra,
    });
    return relay;
  }

  const agentSays = async (agentId: string, taskId: string, body: string) => {
    await domain.createComment({ taskId, body, notify: false, kind: "agent", authorName: `agent (${agentId})`, threadId: agentId });
  };
  const turnEnds = async (agentId: string, text: string | null = null, kind: "completed" | "failed" = "completed", error = "process exited with code 1") => {
    const agent = fake.agents.get(agentId)!;
    agent.status = "idle";
    await server.fire("agent.turn_ended", {
      agent: { id: agentId, workspaceId: agent.workspaceId, parentAgentId: null, provider: agent.provider, cwd: tempDir, title: null },
      turnId: "t",
      outcome: kind === "failed" ? { kind, error: { message: error } } : { kind },
      timeline: text ? [{ type: "assistant_message", text }] : [],
    });
  };
  const relayComments = (taskId: string) => store.tasks.listComments(taskId).filter((c) => c.authorName === RELAY_AUTHOR).map((c) => c.body);

  it("does nothing without relay.json, and nothing with a broken one", async () => {
    const { make } = board();
    make("Work");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await start().reconcileNow();
    expect(fake.created).toHaveLength(0);
    await writeFile(join(tempDir, "relay.json"), "{ not json");
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(0);
    expect(errors).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });

  it("1, 15, 26, 27, 54, 10: executor → reviewer and handoff → Done → sleep, one agent per step", async () => {
    const { home, make } = board();
    const work = make("Work", "todo", "high");
    await writeConfig();
    start();

    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    const executor = fake.created[0]!;
    expect(executor.prompt).toContain("Задача PLG-2, эстафета «factory». Работай по навыку `relay-executor`.");
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    // 15: the same facts twice start nobody new.
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);

    await agentSays(executor.agentId, work.id, "Сделано, тесты 12/12.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow(); // closes the run
    await relay!.reconcileNow(); // reviewer + handoff
    expect(fake.created).toHaveLength(3);
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"));
    const handoff = fake.created.find((c) => c.prompt.includes("Ты передающий"));
    expect(reviewer!.workspaceId).toBe(executor.workspaceId);
    expect(reviewer!.provider).toBe("codex/gpt-6");
    expect(reviewer!.prompt).toContain("Круг проверки 1 из 3");
    expect(handoff!.workspaceId).not.toBe(executor.workspaceId);
    expect(handoff!.prompt).toContain("Ты передающий эстафеты «factory»");
    expect(handoff!.prompt).toContain("Сделано, тесты 12/12.");
    expect(store.tasks.listTaskThreads(home.id).map((t) => t.threadId)).toContain(handoff!.agentId);
    // 69: delegate would move the home task to In Progress; it stays in Backlog.
    expect(store.tasks.getTask(home.id)?.status).toBe("backlog");

    await agentSays(reviewer!.agentId, work.id, "Прогнал тесты 12/12, критерии выполнены.\nВердикт: принято");
    await turnEnds(reviewer!.agentId);
    await turnEnds(handoff!.agentId, "Посмотрел план.\nПервой: нет — новых задач нет");
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("done");
    expect(fake.archivedAgents).toEqual(expect.arrayContaining([reviewer!.agentId, handoff!.agentId]));
    // 54: the handoff's service workspace goes right away; the card's workspace goes once
    // the card is Done and nobody works in it (owner: archive what is no longer needed).
    expect(fake.archivedWorkspaces).toContain(handoff!.workspaceId);
    await relay!.reconcileNow();
    expect(fake.archivedWorkspaces).toContain(executor.workspaceId);
    expect(fake.archivedAgents).toContain(executor.agentId);
    expect(relay!.state.listEvents({ type: "archive" }).some((e) => e.taskKey === "PLG-2" && e.text.includes("в архив рабочее место"))).toBe(true);

    await relay!.reconcileNow();
    await relay!.reconcileNow();
    // Nothing here needs the owner: no Telegram message at all (§19d).
    expect(notices).toHaveLength(0);
    expect(relayComments(home.id).some((b) => b.startsWith("Запущен «Dev» (claude) на PLG-2 — заготовка проекта PLG"))).toBe(true);
    expect(fake.created).toHaveLength(3);

    // 64: every decision is a feed event.
    const events = relay!.state.listEvents({ chainId: "factory" });
    const types = (key: string) => events.filter((e) => e.taskKey === key).map((e) => e.type);
    expect(types("PLG-2")).toEqual(expect.arrayContaining(["launch", "run", "verdict", "status", "archive"]));
    expect(events.find((e) => e.type === "verdict")!.text).toBe("PLG-2: проверяющий — accepted");
    expect(events.find((e) => e.type === "launch" && e.text.startsWith("Проверка PLG-2"))!.text).toContain("(codex, круг 1) — другой провайдер, чем у исполнителя");
    expect(events.filter((e) => e.type === "sleep")).toHaveLength(1);
    // Code decisions are the relay's; the handoff's choice is the handoff agent's.
    expect(events.filter((e) => e.dryRun || e.actor !== "relay").map((e) => [e.type, e.actor])).toEqual([["choice", handoff!.agentId]]);
    expect(relay!.state.listEvents({ project: "plg", type: "verdict" })).toHaveLength(1);
    expect(relay!.state.listEvents({ project: "DST" })).toHaveLength(0);
  });

  it("PLG-70: a changed plan wakes the handoff, its prompt says so and its retry too", async () => {
    board();
    const plan = join(tempDir, "goals.md");
    await writeFile(plan, "# Цели\n");
    await writeConfig({ planFile: plan });
    let clock = Date.now();
    start({ now: () => clock });

    await relay!.reconcileNow();
    const first = fake.created.find((c) => c.prompt.includes("Ты передающий"))!;
    expect(first.prompt).toContain(`Причина запуска:\n- Общий план изменился с прошлого запуска — прочитай его (${plan}) и паспорта проектов заново`);
    expect(first.prompt).not.toContain("Повтор:");

    await turnEnds(first.agentId, null, "failed");
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000; // no turn followed the failure (PLG-234)
    await relay!.reconcileNow(); // closes the failed handoff and starts its retry
    const retry = fake.created.filter((c) => c.prompt.includes("Ты передающий")).at(-1)!;
    expect(retry.agentId).not.toBe(first.agentId);
    expect(retry.prompt).toContain("Общий план изменился с прошлого запуска — прочитай его");
    expect(retry.prompt).toContain("Повтор: прошлый запуск передающего не удался");
  });

  it("PLG-137: the retry of a handoff woken by an owner reply gets the same reply, though the first launch moved the cursor", async () => {
    const { make } = board();
    const asked = make("Question", "on_hold");
    make("Ready");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });

    await relay!.reconcileNow(); // sets the owner cursor
    expect(fake.created.filter((c) => c.prompt.includes("Ты передающий"))).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await domain.createComment({ taskId: asked.id, body: "Делай вариант А", notify: false, kind: "user", authorName: "You" });

    await relay!.reconcileNow();
    const first = fake.created.filter((c) => c.prompt.includes("Ты передающий")).at(-1)!;
    expect(first.prompt).toContain(`Ответил владелец: ${asked.key} (ниже).`);
    expect(first.prompt).toContain("Делай вариант А");

    await turnEnds(first.agentId, null, "failed");
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000; // no turn followed the failure (PLG-234)
    await relay!.reconcileNow(); // closes the failed handoff and starts its retry
    const retry = fake.created.filter((c) => c.prompt.includes("Ты передающий")).at(-1)!;
    expect(retry.agentId).not.toBe(first.agentId);
    expect(retry.prompt).toContain("Повтор: прошлый запуск передающего не удался");
    expect(retry.prompt).toContain(`Ответил владелец: ${asked.key} (ниже).`);
    expect(retry.prompt).toContain(`Владелец ответил (разбери по навыку, шаг «Ответы владельца»):\n### ${asked.key} (on_hold)\nДелай вариант А`);
  });

  it("60, 61, 63: Todo below todoMin → the handoff refills from Backlog; picks go to the feed, no second wake-up", async () => {
    const { home, make } = board();
    const pick = make("Important");
    store.tasks.updateTask(pick.id, { status: "backlog" });
    const later = make("Later");
    store.tasks.updateTask(later.id, { status: "backlog" });
    store.tasks.addTaskLabel(later.id, store.tasks.createLabel({ projectId: home.projectId, name: "later", color: "gray" }).id);
    await writeConfig();
    start();

    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    const handoff = fake.created[0]!;
    expect(handoff.prompt).toContain("Пополнение: в Todo 0 из 3 (todoMin)");
    expect(handoff.prompt).toContain("Из бэклога: <KEY> — почему");

    domain.updateTask({ taskId: pick.id, status: "todo", authorName: `agent (${handoff.agentId})` });
    await turnEnds(handoff.agentId, "Из бэклога: PLG-2 — первая в плане\nПервой: PLG-2 — первая в плане");
    await relay!.reconcileNow(); // closes the handoff
    await relay!.reconcileNow(); // the executor on PLG-2
    expect(fake.created).toHaveLength(2);
    expect(fake.created[1]!.prompt).toContain("Задача PLG-2");
    const backlogEvents = relay!.state.listEvents({ type: "backlog" });
    expect(backlogEvents).toEqual([expect.objectContaining({ taskKey: "PLG-2", text: "Из бэклога: PLG-2 — первая в плане.", actor: handoff.agentId })]);
    // Only a `later` task is left in Backlog: nobody is woken for a refill.
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(2);
  });

  it("28: «вернуть» → the next executor continues in the same workspace", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Готово.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.provider.startsWith("codex"))!;
    await agentSays(reviewer.agentId, work.id, "- нет теста на пустой ввод\nВердикт: вернуть");
    await turnEnds(reviewer.agentId);
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual(["rework"]);
    // The handoff is still at work: wait for it, then the continuation starts.
    const handoff = fake.created.find((c) => c.agentId !== executor.agentId && c.agentId !== reviewer.agentId)!;
    await turnEnds(handoff.agentId, "Первой: нет");
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const again = fake.created.at(-1)!;
    expect(again.agentId).not.toBe(executor.agentId);
    expect(again.workspaceId).toBe(executor.workspaceId);
    expect(again.prompt).toContain("Продолжение: проверяющий вернул задачу на доработку.");
    expect(again.prompt).toContain("продолжи ветку");
    expect(relay!.state.listResumes()).toHaveLength(0);
  });

  it("3, 4: a permission request is a feed event and waits for the digest; a failed turn retries once", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    fake.agents.get(executor.agentId)!.pendingPermissions = [{ id: "perm-7", name: "Bash", input: { command: "rm -rf /mnt/d/tmp/x/*" } }];
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(notices).toHaveLength(0);
    const asked = relay!.state.listEvents({ type: "note" }).filter((e) => e.text.includes("ждёт разрешения"));
    expect(asked.map((e) => e.text)).toEqual([`${work.key}: агент ждёт разрешения: Bash: \`rm -rf /mnt/d/tmp/x/*\``]);
    const held = store.db.prepare<[], { channel: string; hold_minutes: number; text: string }>("SELECT channel, hold_minutes, text FROM relay_outbox WHERE key LIKE 'notify:permission:%'").all();
    expect(held).toEqual([{ channel: "digest", hold_minutes: 30, text: `${work.key} «Work»: агент ждёт разрешения: Bash: \`rm -rf /mnt/d/tmp/x/*\`` }]);
    fake.agents.get(executor.agentId)!.pendingPermissions = [];
    await turnEnds(executor.agentId, null, "failed");
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000; // no turn followed the failure (PLG-212)
    await relay!.reconcileNow(); // closes the run: Todo + retry record
    await relay!.reconcileNow(); // the queue retries it
    expect(fake.created).toHaveLength(2);
    expect(fake.created[1]!.prompt).toContain("Это повтор: прошлая попытка упала с ошибкой «process exited with code 1»");
    // One workspace per card: the retry starts where the first attempt worked.
    expect(fake.created[1]!.workspaceId).toBe(executor.workspaceId);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
  });

  // Live on 28.12 (DST-66): a request hung from 22:41 to 23:03, and at 23:11, 30 minutes after it came, the
  // director got «агент ждёт разрешения» — the row was seen 8 minutes before, within the old 20-minute grace.
  it("PLG-151: a permission answered before its 30 minutes is gone, not in the digest; one hanging 31 minutes is", async () => {
    const { make } = board();
    make("Work");
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    await writeConfig({}, { notify: { decision: inbox, digest: inbox } });
    const t0 = Date.now();
    let clock = t0;
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    const agent = fake.agents.get(executor.agentId)!;
    const asks = () => notices.filter((n) => n.join(" ").includes("ждёт разрешения"));
    const outbox = (key: string) => store.db.prepare<[string], { status: string | null }>("SELECT status FROM relay_outbox WHERE key = ?").get(key)?.status;
    const at = async (minutes: number) => {
      clock = t0 + minutes * 60_000;
      agent.updatedAt = new Date(clock).toISOString();
      await relay!.reconcileNow();
    };

    // Hangs 20 minutes, then answered; 10 minutes later (30 after it came) — no line.
    agent.pendingPermissions = [{ id: "perm-1", name: "Bash", input: { command: "ls" } }];
    await at(1);
    await at(11);
    await at(21);
    agent.pendingPermissions = [];
    await at(22);
    await at(31);
    expect(asks()).toEqual([]);
    expect(outbox("notify:permission:perm-1")).toBe("gone");

    // Hangs 31 minutes — the line is there.
    agent.pendingPermissions = [{ id: "perm-2", name: "Bash", input: { command: "pwd" } }];
    await at(32);
    await at(47);
    await at(61); // 29 minutes — not yet
    expect(asks()).toEqual([]);
    await at(63); // 31 minutes
    expect(asks()).toEqual([["inbox", expect.any(String), expect.stringContaining("агент ждёт разрешения: Bash: `pwd`")]]);
    expect(outbox("notify:permission:perm-2")).toBe("sent");
  });

  // Live on 29.12 (PLG-158, PLG-201, SRC-49): a comment with --notify to a working executor interrupts its
  // turn (`canceled`) and Paseo starts the next one at once; the relay closed the run «ход остановлен владельцем».
  const turnInterrupted = async (agentId: string) => {
    const agent = fake.agents.get(agentId)!;
    await server.fire("agent.turn_ended", {
      agent: { id: agentId, workspaceId: agent.workspaceId, parentAgentId: null, provider: agent.provider, cwd: tempDir, title: null },
      turnId: "t",
      outcome: { kind: "canceled" },
      timeline: [],
    });
  };

  it("PLG-227: «Ведущий:» with --notify interrupts the executor's turn and a new one begins — its run stays open; when the agent then fails, the task goes back to Todo and is carried on in its workspace", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Начал, читаю код.");
    await domain.createComment({ taskId: work.id, body: "Ведущий: делай по плану, интерфейс тот же.", notify: true, kind: "agent", authorName: "agent (lead)", threadId: "lead", awaitDelivery: true }, fake.paseo as never);
    expect(fake.sent.filter(([id, text]) => id === executor.agentId && text.includes("Ведущий: делай по плану"))).toHaveLength(1);
    await turnInterrupted(executor.agentId); // the agent stays running: its new turn with the comment
    clock = Date.now() + 4_000; // the pass after the debounce
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const runs = relay!.state.listRunsForTask(work.id);
    expect(runs.filter((r) => !r.endedAt).map((r) => r.agentId)).toEqual([executor.agentId]);
    expect(relay!.state.listEvents({}).some((e) => e.text.includes("остановлен владельцем"))).toBe(false);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(fake.created).toHaveLength(1);

    await turnEnds(executor.agentId, null, "failed");
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000; // no turn followed the failure (PLG-212)
    await relay!.reconcileNow(); // closes the run: Todo + retry record
    await relay!.reconcileNow(); // the queue carries it on
    expect(fake.created).toHaveLength(2);
    expect(fake.created[1]!.workspaceId).toBe(executor.workspaceId);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
  });

  it("PLG-227: the owner stopped the executor's turn and no turn followed — the run closes «ход остановлен владельцем», the task stays the owner's", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    fake.agents.get(executor.agentId)!.status = "idle";
    await turnInterrupted(executor.agentId);
    clock = Date.now() + 4_000;
    await relay!.reconcileNow();
    const run = relay!.state.listRunsForTask(work.id)[0]!;
    expect(run).toMatchObject({ outcome: "canceled", detail: "ход остановлен владельцем" });
    expect(relay!.state.listEvents({ type: "run" }).some((e) => e.text.includes("ход остановлен владельцем"))).toBe(true);
    clock = Date.now() + 60 * 60_000; // past the orphan's grace: not given back to the queue
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(fake.created).toHaveLength(1);
  });

  // FVP-39 on 29.12 (Almaty): started 22:54:20, the lead's «Ведущий:» with --notify interrupted its turn at
  // 22:54:57 and a new one began; at 22:58:55 the PC was restarted — the app stopped the daemon, the turn
  // failed «Failed to spawn Claude Code process: Process launcher helper IPC disconnected unexpectedly» while
  // the relay was already down. The daemon came back at 23:08:35; the relay's last seen turn was the canceled
  // one, and it closed the run «ход остановлен владельцем»: the task stood In Progress 15 hours (PLG-246).
  const SPAWN = "Failed to spawn Claude Code process: Process launcher helper IPC disconnected unexpectedly";
  it("PLG-246: a turn interrupted by --notify, then the daemon stopped with the turn after it — the first pass after the start returns the task as closed with the daemon, not the owner's stop; the continuation runs in its workspace, off the day's limit", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig({ limits: { runsPerTaskPerDay: 1 } });
    let shift = 0;
    start({ now: () => Date.now() + shift });
    await relay!.reconcileNow();
    const executor = fake.created.find((c) => executorsOn(work.key, c))!;
    await domain.createComment({ taskId: work.id, body: "Ведущий: fv report бери из ветки.", notify: true, kind: "agent", authorName: "agent (lead)", threadId: "lead", awaitDelivery: true }, fake.paseo as never);
    await turnInterrupted(executor.agentId); // the agent works on: its new turn with the comment
    shift = 4_000;
    await relay!.reconcileNow();
    expect(relay!.state.listRunsOfAgent(executor.agentId)).toEqual([expect.objectContaining({ endedAt: null, lastTurn: "canceled" })]);

    // The PC restarts: the relay stops with the daemon; the turn's failure reaches nobody, the agent is closed.
    relay!.stop();
    relay = null;
    fake.agents.get(executor.agentId)!.status = "closed";
    shift = 10 * 60_000;
    start({ now: () => Date.now() + shift });
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(relay!.state.listRunsOfAgent(executor.agentId)).toEqual([expect.objectContaining({ outcome: "silent", detail: "сессия закрыта перезапуском демона" })]);
    expect(relay!.state.listEvents({}).some((e) => e.text.includes("остановлен владельцем"))).toBe(false);
    expect(relay!.state.listEvents({ type: "status" }).some((e) => e.taskId === work.id && e.text.startsWith(`${work.key}: демон перезапущен в `))).toBe(true);

    await relay!.reconcileNow();
    const runs = fake.created.filter((c) => executorsOn(work.key, c));
    expect(runs).toHaveLength(2);
    expect(runs[1]!.workspaceId).toBe(executor.workspaceId);
    expect(runs[1]!.prompt).toContain("Продолжение: демон Paseo перезапустили");
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
  });

  it("PLG-246: the executor's process did not start («Failed to spawn … process»), the relay saw the failure — Todo as a continuation on that pass, the cause in the feed and on the card, not counted against the day nor as a failure", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig({ limits: { runsPerTaskPerDay: 1 } });
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created.find((c) => executorsOn(work.key, c))!;
    await agentSays(executor.agentId, work.id, "Начал: собираю APK.");
    await turnEnds(executor.agentId, null, "failed", SPAWN);
    fake.agents.get(executor.agentId)!.status = "error";
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000; // no turn followed the failure (PLG-212)
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    const [run] = relay!.state.listRunsOfAgent(executor.agentId);
    expect(run).toMatchObject({ outcome: "silent", detail: `процесс агента не запустился: ${SPAWN}` });
    expect(wasNoWork(run!)).toBe(true);
    expect(relay!.state.listResumes()).toEqual([expect.objectContaining({ taskId: work.id, reason: "spawn", workspaceId: executor.workspaceId })]);
    const line = relay!.state.listEvents({ type: "status" }).find((e) => e.taskId === work.id && e.text.includes("процесс исполнителя"))!;
    expect(line.text).toContain(`${work.key}: процесс исполнителя (агент ${executor.agentId}) не запустился в `);
    expect(line.text).toContain(SPAWN);
    expect(line.text).toContain("запуск не считается в дневной лимит задачи");
    expect(relayComments(work.id).some((b) => b.startsWith("Эстафета: в ") && b.includes("процесс исполнителя не запустился"))).toBe(true);
    // Not «исполнитель — failed» with a retry: no failure of the task.
    expect(relay!.state.listResumes().filter((r) => r.reason === "retry")).toEqual([]);
    // No report to hand off.
    expect(relay!.state.listUnhandedReports("factory").map((r) => r.agentId)).not.toContain(executor.agentId);

    await relay!.reconcileNow();
    const runs = fake.created.filter((c) => executorsOn(work.key, c));
    expect(runs).toHaveLength(2);
    expect(runs[1]!.workspaceId).toBe(executor.workspaceId);
    expect(runs[1]!.prompt).toContain("Продолжение: процесс прошлого исполнителя не запустился");
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.includes(`на ${work.key} (продолжение: процесс прошлого исполнителя не запустился)`))).toBe(true);
    expect(relay!.state.listEvents({ type: "sleep" }).filter((e) => e.text.includes("запусков исполнителя сегодня"))).toEqual([]);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
  });

  // Live on 29.12 18:38 Almaty (DST-52, PLG-122): claude's account ran out, the turn failed, and ZeroSub carried the
  // session on in the same agent — a new turn on another account 1–3 s later. The relay's pass 4–6 s after the
  // failure took it for the end: «исполнитель — failed», the task back in Todo while its executor worked on.
  const FIVE_HOUR = "You've hit your 5-hour limit · resets 7pm (Asia/Almaty)";
  const turnStarts = async (agentId: string) => {
    const agent = fake.agents.get(agentId)!;
    agent.status = "running";
    agent.updatedAt = new Date().toISOString();
    await server.fire("agent.turn_started", { agent: { id: agentId, workspaceId: agent.workspaceId, parentAgentId: null, provider: agent.provider, cwd: tempDir, title: null }, turnId: "t2" });
  };
  const executorFailedLines = (key: string) => relay!.state.listEvents({ type: "run" }).filter((e) => e.text.startsWith(`${key}: исполнитель — failed`));

  it("PLG-212: the executor's turn failed on the account's limit and ZeroSub began a new turn in the same agent 1 s later — the task stays In Progress, no «исполнитель — failed», no retry; its report closes the run as usual", async () => {
    const { make } = board();
    const work = make("Work");
    make("Next");
    await writeConfig({ concurrency: 1 });
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await turnEnds(executor.agentId, null, "failed", FIVE_HOUR);
    clock = Date.now() + 1_000;
    await turnStarts(executor.agentId); // ZeroSub: the same session on another account
    clock = Date.now() + 6_000; // the pass of 29.12, 6 s after the failure
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(executorFailedLines(work.key)).toEqual([]);
    expect(relay!.state.listResumes()).toEqual([]);
    expect(relay!.state.listOpenRuns().map((r) => r.agentId)).toEqual([executor.agentId]);
    expect(fake.created).toHaveLength(1); // no retry, and «Next» waits for the slot the executor holds
    // The account's limit is still said once.
    expect(relay!.state.listEvents({}).filter((e) => e.text.startsWith("Провайдер claude: лимит"))).toHaveLength(1);
    // Long after the failure, the new turn still at work: the same.
    clock = Date.now() + 10 * 60_000;
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(executorFailedLines(work.key)).toEqual([]);
    // The new turn reports and ends: the run closes «reported», as any other.
    await agentSays(executor.agentId, work.id, "Готово к проверке.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    expect(relay!.state.listRunsForTask(work.id).find((r) => r.role === "executor")).toMatchObject({ agentId: executor.agentId, outcome: "reported" });
    expect(executorFailedLines(work.key)).toEqual([]);
  });

  it("PLG-212: the pass lands between the failure and ZeroSub's new turn — it waits, and the new turn keeps the task In Progress", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await turnEnds(executor.agentId, null, "failed", FIVE_HOUR);
    clock = Date.now() + 500;
    await relay!.reconcileNow(); // the agent idle, no new turn yet
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(relay!.state.listOpenRuns()).toHaveLength(1);
    await turnStarts(executor.agentId);
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 60_000;
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(executorFailedLines(work.key)).toEqual([]);
    expect(fake.created).toHaveLength(1);
  });

  it("PLG-212: the session really stopped (no new turn) — after the wait the task is back in Todo with its retry in the same workspace, as before", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await turnEnds(executor.agentId, null, "failed", FIVE_HOUR);
    clock = Date.now() + 4_000;
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress"); // still within the wait
    expect(executorFailedLines(work.key)).toEqual([]);
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000;
    await relay!.reconcileNow(); // closes the run: Todo + retry record
    expect(executorFailedLines(work.key).map((e) => e.text)).toEqual([`${work.key}: исполнитель — failed (${FIVE_HOUR})`]);
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(relay!.state.listResumes()).toEqual([expect.objectContaining({ taskId: work.id, reason: "retry", workspaceId: executor.workspaceId })]);
  });

  it("PLG-212: the relay looks again by itself right after the wait — a session that really stopped is back in Todo without the next interval pass", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { make } = board();
      const work = make("Work");
      await writeConfig();
      let clock = Date.now();
      start({ now: () => clock });
      await relay!.reconcileNow();
      const executor = fake.created[0]!;
      await turnEnds(executor.agentId, null, "failed", FIVE_HOUR); // schedules the pass after the debounce
      clock = Date.now() + 3_100;
      await relay!.reconcileNow(); // the pass after the debounce (an hour in these tests)
      expect(store.tasks.getTask(work.id)?.status).toBe("in_progress"); // within the wait
      clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_500;
      await vi.advanceTimersByTimeAsync(FAILED_TURN_SETTLE_MS); // the wake, not the hourly debounce and interval of the test
      // The wake's pass does file and process I/O: wait for its end, not a number of ticks (PLG-219: under load
      // 100 setImmediate were not enough and the task was still In Progress).
      await relay!.settled();
      expect(store.tasks.getTask(work.id)?.status).toBe("todo");
      expect(executorFailedLines(work.key)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // PLG-234: the same for the reviewer and the handoff (29.12 13:38:48Z: the reviewer of PLG-199 closed «проверяющий —
  // failed (You've hit your 5-hour limit…)» — a retry of the check would start beside the carried-on turn).
  const failedLines = (key: string) => relay!.state.listEvents({}).filter((e) => e.text.startsWith(`${key}: `) && e.text.includes("— failed"));
  const checksOf = () => fake.created.filter((c) => c.prompt.includes("Ты проверяющий"));

  it("PLG-234: the reviewer's turn failed on the account's limit and the same agent began a new turn 1 s later — the check goes on, no retry, no «проверяющий — failed»; its verdict closes the task", async () => {
    const { make } = board();
    const work = make("Work", "in_review");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const check = checksOf()[0]!;
    await turnEnds(check.agentId, null, "failed", FIVE_HOUR);
    clock = Date.now() + 1_000;
    await turnStarts(check.agentId); // ZeroSub: the same session on another account
    clock = Date.now() + 6_000;
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(checksOf()).toHaveLength(1);
    expect(failedLines(work.key)).toEqual([]);
    expect(relay!.state.listEvents({}).some((e) => e.text.includes("проверка не удалась"))).toBe(false);
    expect(relay!.state.listOpenRuns().map((r) => [r.role, r.agentId])).toEqual([["reviewer", check.agentId]]);
    expect(fake.archivedAgents).not.toContain(check.agentId);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_review");
    // Long after, the new turn still at work: the same.
    clock = Date.now() + 10 * 60_000;
    await relay!.reconcileNow();
    expect(checksOf()).toHaveLength(1);
    expect(failedLines(work.key)).toEqual([]);
    // Its verdict: the usual way.
    await agentSays(check.agentId, work.id, "Проверил.\nВердикт: принято");
    await turnEnds(check.agentId);
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("done");
    expect(relay!.state.listRunsForTask(work.id).filter((r) => r.role === "reviewer").map((r) => [r.agentId, r.outcome])).toEqual([[check.agentId, "accepted"]]);
    expect(failedLines(work.key)).toEqual([]);
  });

  it("PLG-234: the reviewer's session really stopped (no new turn) — within the wait nothing, after it the check failed and its retry, as before", async () => {
    const { make } = board();
    const work = make("Work", "in_review");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const check = checksOf()[0]!;
    await turnEnds(check.agentId, null, "failed", "process exited with code 1");
    clock = Date.now() + 4_000;
    await relay!.reconcileNow();
    expect(failedLines(work.key)).toEqual([]);
    expect(checksOf()).toHaveLength(1);
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000;
    await relay!.reconcileNow(); // closes the check as failed
    await relay!.reconcileNow(); // its retry
    expect(relay!.state.listRunsForTask(work.id).filter((r) => r.role === "reviewer").map((r) => r.outcome)).toEqual(["failed", null]);
    expect(failedLines(work.key)).toHaveLength(1);
    expect(checksOf()).toHaveLength(2);
  });

  it("PLG-234: the handoff's turn failed on the account's limit and the same agent began a new turn — no retry of the handoff, its «Первой:» is the choice", async () => {
    board();
    const plan = join(tempDir, "goals.md");
    await writeFile(plan, "# Цели\n");
    await writeConfig({ planFile: plan });
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const handoffs = () => fake.created.filter((c) => c.prompt.includes("Ты передающий"));
    const first = handoffs()[0]!;
    await turnEnds(first.agentId, null, "failed", FIVE_HOUR);
    clock = Date.now() + 1_000;
    await turnStarts(first.agentId);
    clock = Date.now() + 6_000;
    await relay!.reconcileNow();
    clock = Date.now() + 10 * 60_000;
    await relay!.reconcileNow();
    expect(handoffs()).toHaveLength(1);
    expect(relay!.state.listOpenRuns().map((r) => [r.role, r.agentId])).toEqual([["handoff", first.agentId]]);
    expect(relay!.state.listEvents({}).some((e) => e.text.includes("Передающий не справился") || e.text.includes("передающий — failed"))).toBe(false);
    await turnEnds(first.agentId, "Посмотрел доску.\nПервой: нет — работы нет");
    await relay!.reconcileNow();
    expect(relay!.state.listRunsOfAgent(first.agentId).map((r) => r.outcome)).toEqual(["choice"]);
    expect(handoffs()).toHaveLength(1);
  });

  it("a restart between agent creation and setRunAgent: the agent is adopted, no second one (review blocker 1)", async () => {
    const { make } = board();
    const work = make("Work", "in_review");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    // Simulate the crash window: the run lost its agent id.
    const open = relay!.state.listOpenRuns().find((r) => r.role === "reviewer")!;
    store.db.prepare("UPDATE relay_runs SET agent_id = NULL WHERE id = ?").run(open.id);
    relay!.stop();
    relay = null;
    start();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты проверяющий"))).toHaveLength(1);
    expect(relay!.state.getRun(open.id)?.agentId).toBe(reviewer.agentId);
    expect(relay!.state.getRun(open.id)?.endedAt).toBeNull();
    expect(store.tasks.getTask(work.id)?.status).toBe("in_review");
  });

  it("a launch error of the reviewer is retried once, then waits for tomorrow — never the owner (review blocker 3)", async () => {
    const { make } = board();
    const work = make("Work", "in_review");
    await writeConfig({ executors: { PLG: { preset: "Dev", reviewPresets: ["Review Codex", "Review Claude"] } } });
    preset("Review Claude", "claude");
    const realCreate = fake.paseo.workspaces.create;
    fake.paseo.workspaces.create = async () => {
      throw new Error("daemon busy");
    };
    start();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    errors.mockRestore();
    fake.paseo.workspaces.create = realCreate;
    const runs = relay!.state.listRunsForTask(work.id).filter((r) => r.role === "reviewer");
    expect(runs.map((r) => [r.attempt, r.outcome])).toEqual([[1, "failed"], [2, "failed"]]);
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).not.toContain("approve");
    expect(notices).toHaveLength(0);
  });

  it("PLG-36: Codex refuses for its limit → one error in the feed, the next check goes to Claude with the reason in its launch event", async () => {
    const { make } = board();
    const a = make("A", "in_review");
    const b = make("B", "in_review");
    preset("Review Claude", "claude");
    await writeConfig({ concurrency: 3, executors: { PLG: { preset: "Dev", reviewPresets: ["Review Codex", "Review Claude"] } } }, { maxAgents: 5 });
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const first = fake.created.filter((c) => c.provider.startsWith("codex"));
    expect(first).toHaveLength(2);
    const limit = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:10 AM.";
    for (const c of first) await turnEnds(c.agentId, null, "failed", limit);
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000; // no turn followed the failure (PLG-234)
    await relay!.reconcileNow(); // both checks closed as failed
    const c = make("C", "in_review");
    await relay!.reconcileNow(); // retries of A and B, and C — none on Codex
    expect(fake.created.filter((x) => x.provider.startsWith("codex"))).toHaveLength(2);
    expect(fake.created.filter((x) => x.provider.startsWith("claude") && x.prompt.includes("Ты проверяющий"))).toHaveLength(3);
    const errors = relay!.state.listEvents({ type: "error" });
    expect(errors.map((e) => e.text)).toEqual([expect.stringMatching(/^Провайдер codex: лимит провайдера/)]);
    const launch = relay!.state.listEvents({ type: "launch" }).find((e) => e.taskId === c.id)!;
    expect(launch.text).toMatch(/^Проверка PLG-\d+: запущен «Review Claude» \(claude, круг 1\) — «Review Codex» пропущена: у codex лимит провайдера/);
    expect([a.id, b.id].every((id) => relay!.state.listRunsForTask(id).filter((r) => r.role === "reviewer").length === 2)).toBe(true);
  });

  it("PLG-37: the reviewer's daily limit used up → one event in the feed with the key and the reason, not repeated that day; sleep names the task", async () => {
    const { make } = board();
    const work = make("Work", "in_review");
    await writeConfig({ limits: { runsPerTaskPerDay: 1 } });
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const check = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    await turnEnds(check.agentId, null, "failed", "ветка исполнителя изменилась");
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000; // no turn followed the failure (PLG-234)
    await relay!.reconcileNow(); // the check closed as failed: one real run of one
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты проверяющий"))).toHaveLength(1);
    const deferred = relay!.state.listEvents({ type: "pause" }).filter((e) => e.text.includes("отложена до завтра"));
    expect(deferred.map((e) => [e.taskKey, e.text])).toEqual([[work.key, `${work.key}: проверка отложена до завтра — запусков проверяющего сегодня 1 из 1.`]]);
    const sleep = relay!.state.listEvents({ type: "sleep" }).map((e) => e.text);
    expect(sleep).toContain(`Сон: работы нет до завтра — ${work.key} ждут дневного лимита.`);
    expect(sleep).not.toContain("Сон: работы нет.");
  });

  it("19d: two launch errors of the executor → Todo, no owner labels, no decision; tried again the next day (PLG-2 review round 1, defect 3)", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig({ executors: { PLG: { preset: "Dev", fallbackPreset: "Dev B", reviewPresets: ["Review Codex"] } } });
    preset("Dev B", "codex");
    let clock = Date.now();
    const realCreate = fake.paseo.workspaces.create;
    fake.paseo.workspaces.create = async () => {
      throw new Error("daemon unavailable");
    };
    start({ now: () => clock });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    errors.mockRestore();
    fake.paseo.workspaces.create = realCreate;
    const runs = relay!.state.listRunsForTask(work.id).filter((r) => r.role === "executor");
    expect(runs.map((r) => [r.attempt, r.outcome])).toEqual([[1, "failed"], [2, "failed"]]);
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual([]);
    const outbox = store.db.prepare<[], { key: string; channel: string }>("SELECT key, channel FROM relay_outbox").all();
    expect(outbox.filter((row) => row.channel === "decision")).toEqual([]);
    expect(outbox.filter((row) => row.key.startsWith("notify:two-failures:"))).toEqual([expect.objectContaining({ channel: "digest" })]);
    expect(relayComments(work.id).join("\n")).not.toContain("решение за владельцем");

    // The same day: no third attempt. The next day: the queue tries again.
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Задача PLG-2"))).toHaveLength(0);
    clock += 24 * 3600_000;
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Задача PLG-2"))).toHaveLength(1);
  });

  it("87: the executor sets In Review but its turn goes on: no reviewer until the turn ends (PLG-2 review round 1, defect 1)", async () => {
    const { make } = board();
    const work = make("Work");
    make("Next");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    expect(relay!.state.listOpenRuns().map((r) => r.agentId)).toEqual([executor.agentId]);
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    expect(relay!.state.listRunsForTask(work.id).find((r) => r.role === "executor")?.outcome).toBe("reported");
    expect(fake.created.length).toBeGreaterThan(1);
  });

  // ZeroSub carries a failed session on in a new agent of the same workspace (its server/handoff.ts):
  // bound to another account, not attached to the task, the label as its only link.
  const CREDIT = "Credit balance is too low · Add funds: clau.de/add-funds";
  // An executor's instructions for a task (the reviewer's start with the same line).
  const executorsOn = (key: string, created: { prompt: string }) => created.prompt.includes(`Задача ${key},`) && !created.prompt.includes("Ты проверяющий");
  const zeroSubContinues = (executor: { agentId: string; workspaceId: string }, key: string, title: string) => {
    const continuation: Agent = {
      id: "zerosub-continuation",
      status: "running",
      provider: "codex",
      workspaceId: executor.workspaceId,
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      archivedAt: null,
      pendingPermissions: [],
      lastError: null,
      title: `${key} · ${title} (continued on ChatGPT)`,
      labels: { "zerosub.continued-from": executor.agentId },
    };
    fake.agents.set(continuation.id, continuation);
    return continuation;
  };

  it("PLG-94: the executor failed on «Credit balance is too low» and ZeroSub carried its session on — the relay sees the continuation, starts no retry into its folder, and reads its report", async () => {
    const { make } = board();
    const work = make("Work");
    make("Next");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    const failed = relay!.state.listOpenRuns()[0]!;
    await turnEnds(executor.agentId, null, "failed", CREDIT);
    // The continuation is there half a second after the failure — before the relay's pass (27.12, 14:28:53 and 14:28:57).
    const continuation = zeroSubContinues(executor, work.key, work.title);

    await relay!.reconcileNow(); // the pass that sees the failure
    expect(fake.created).toHaveLength(1); // no retry
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(relay!.state.listResumes()).toEqual([]);
    const runs = relay!.state.listRunsForTask(work.id);
    expect(runs.map((r) => [r.agentId, r.outcome, r.detail, r.reason])).toEqual([
      [executor.agentId, "failed", CREDIT, "queue"],
      [continuation.id, null, null, `continuation:${failed.id}`],
    ]);
    expect(runs[1]).toMatchObject({ workspaceId: executor.workspaceId, provider: "codex", presetName: "Dev", attempt: 1, lastTurn: null, startedAt: continuation.createdAt });
    // A session of the card, like an agent the relay started.
    expect(store.tasks.listTaskThreads(work.id).map((t) => [t.threadId, t.workspaceId, t.liveStatus, t.title])).toContainEqual([continuation.id, executor.workspaceId, "working", continuation.title!]);
    const line = relay!.state.listEvents({ type: "launch" }).find((e) => e.text.includes("продолжение сбойной сессии"))!;
    expect(line).toMatchObject({ taskId: work.id, taskKey: work.key });
    expect(line.text).toBe(`${work.key}: продолжение сбойной сессии — агент ${continuation.id} (codex) продолжает исполнителя ${executor.agentId.slice(0, 8)} в том же рабочем месте; задача не возвращается в Todo, повтор не запускается.`);

    // While it works: its run is the open one, the task is left alone.
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    expect(relay!.state.listOpenRuns().map((r) => r.agentId)).toEqual([continuation.id]);
    expect(relay!.state.listEvents({ type: "launch" }).filter((e) => e.text.includes("продолжение сбойной сессии"))).toHaveLength(1);

    // Its report: the usual way from there — the run closes with it, the check follows.
    await agentSays(continuation.id, work.id, "Сделано, тесты 12/12.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${continuation.id})` });
    await turnEnds(continuation.id);
    await relay!.reconcileNow();
    const report = store.tasks.listComments(work.id).find((c) => c.body.startsWith("Сделано"))!;
    expect(relay!.state.listRunsForTask(work.id).at(-1)).toMatchObject({ agentId: continuation.id, outcome: "reported", reportCommentId: report.id, suggestion: "нет" });
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    expect(reviewer).toBeDefined();
    expect(reviewer.prompt).toContain("Сделано, тесты 12/12");
    // One executor was started for the task in all: the failed one. The continuation is ZeroSub's, not the relay's.
    expect(fake.created.filter((c) => executorsOn(work.key, c))).toHaveLength(1);
  });

  it("PLG-94: the pass came before the continuation — the task is back in Todo with its retry, the continuation gets a run and the task its place back", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    let clock = Date.now();
    start({ now: () => clock });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    const failed = relay!.state.listOpenRuns()[0]!;
    await turnEnds(executor.agentId, null, "failed", CREDIT);
    clock = Date.now() + FAILED_TURN_SETTLE_MS + 1_000; // past the wait for a turn in the same agent (PLG-212)
    await relay!.reconcileNow(); // only the failure is seen: Todo with a retry, as before
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(relay!.state.listResumes()).toEqual([expect.objectContaining({ taskId: work.id, reason: "retry", note: CREDIT })]);
    // ZeroSub starts the continuation before the pass that would launch the retry.
    const continuation = zeroSubContinues(executor, work.key, work.title);
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1); // the retry is not started
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(relay!.state.listResumes()).toEqual([]);
    expect(relay!.state.listOpenRuns()).toEqual([expect.objectContaining({ taskId: work.id, agentId: continuation.id, attempt: 1, reason: `continuation:${failed.id}` })]);
    expect(store.tasks.listTaskThreads(work.id).map((t) => t.threadId)).toContain(continuation.id);
    expect(relay!.state.listEvents({ type: "launch" }).map((e) => e.text)).toEqual([
      `${work.key}: продолжение сбойной сессии — агент ${continuation.id} (codex) продолжает исполнителя ${executor.agentId.slice(0, 8)} в том же рабочем месте; задача снова в работе, повтор не запускается.`,
      `Запущен «Dev» (claude) на ${work.key} — заготовка проекта PLG.`, // newest first
    ]);
    // Then it is a run like any other.
    await agentSays(continuation.id, work.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${continuation.id})` });
    await turnEnds(continuation.id);
    await relay!.reconcileNow();
    expect(relay!.state.listOpenRuns().some((r) => r.taskId === work.id)).toBe(false);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_review");
  });

  it("PLG-94: the continuation finished before the relay's pass — its report, written before the relay knew of it, is its run's", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await turnEnds(executor.agentId, null, "failed", CREDIT);
    // ZeroSub's continuation starts, reports and ends its turn — all before the relay's pass.
    const continuation = zeroSubContinues(executor, work.key, work.title);
    continuation.status = "idle";
    continuation.updatedAt = new Date().toISOString();
    await agentSays(continuation.id, work.id, "Сделано до того, как эстафета посмотрела.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${continuation.id})` });
    await relay!.reconcileNow(); // the failure and the finished continuation in one pass
    expect(fake.created).toHaveLength(1);
    expect(relay!.state.listOpenRuns().map((r) => [r.agentId, r.lastTurn, r.startedAt])).toEqual([[continuation.id, "completed", continuation.createdAt]]);
    await relay!.reconcileNow();
    const report = store.tasks.listComments(work.id).find((c) => c.body.startsWith("Сделано до того"))!;
    expect(relay!.state.listRunsForTask(work.id).at(-1)).toMatchObject({ agentId: continuation.id, outcome: "reported", reportCommentId: report.id });
    expect(relay!.state.listResumes()).toEqual([]);
  });

  it("PLG-94: a project's own limit in relay.json — one agent at a time there, executor and reviewer alike, with a worktree preset; the handoff is told", async () => {
    const { make } = board();
    const first = make("First");
    const second = make("Second");
    domain.createPreset({ name: "Tree Dev", providerId: "claude", modelId: "claude-opus-5-5", reasoningLevel: "high", permissionMode: "auto", environmentKind: "new-worktree" });
    // The key's case is the owner's: «plg» is PLG.
    await writeConfig({ concurrency: 4, maxAgents: 4, projectLimits: { plg: { executors: 1 } }, executors: { PLG: { preset: "Tree Dev", reviewPresets: ["Review Codex"] } } }, { maxAgents: 4 });
    start();
    await relay!.reconcileNow();
    // Second waits: the project has the one place, and the preset is a worktree one.
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]!.prompt).toContain(`Задача ${first.key},`);
    const note = relay!.state.listEvents({ type: "note" }).find((e) => e.text.includes("лимит проекта"))!;
    expect(note).toMatchObject({ taskId: second.id, taskKey: second.key });
    expect(note.text).toBe(`PLG: ${second.key} ждёт — лимит проекта, занято 1 из 1.`);
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    expect(relay!.state.listEvents({ type: "note" }).filter((e) => e.text.includes("лимит проекта"))).toHaveLength(1); // once for the task and its reason, not every pass

    // First reported: the check takes the project's place, Second still waits.
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, first.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: first.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow(); // the run closes; the place is kept for the check
    expect(fake.created).toHaveLength(1);
    await relay!.reconcileNow(); // the check and the handoff for the report
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    expect(reviewer).toBeDefined();
    expect(fake.created.some((c) => c.prompt.includes(`Задача ${second.key},`))).toBe(false);
    const handoff = fake.created.find((c) => c.prompt.includes("Ты передающий"))!;
    expect(handoff.prompt).toContain("в проекте одновременно: PLG — 1");

    // «Принято»: the place is free again — Second starts in the same pass.
    await agentSays(reviewer.agentId, first.id, "Всё сходится.\nВердикт: принято");
    await turnEnds(reviewer.agentId);
    await turnEnds(handoff.agentId, "Очередь ясна.\nПервой: нет");
    await relay!.reconcileNow();
    expect(store.tasks.getTask(first.id)?.status).toBe("done");
    expect(fake.created.filter((c) => c.prompt.includes(`Задача ${second.key},`))).toHaveLength(1);
  });

  it("PLG-110: a session started by hand stopped on its provider's limit and nobody came — the next task of the project is given out meanwhile, then the task is carried on in its workspace as a continuation", async () => {
    const { make } = board();
    const work = make("Work");
    let shift = 0;
    await writeConfig({ concurrency: 2, projectLimits: { PLG: { executors: 1 } } }, { maxAgents: 4 });
    start({ now: () => Date.now() + shift });
    // As 27.12 on DST-47: a session outside any run of the relay took the task In Progress.
    const dev = store.tasks.listPresets().find((p) => p.name === "Dev")!;
    const manual = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    await agentSays(manual.threadId, work.id, "Промежуточно: ветка work-1, WIP-коммит abc123.");
    // Its turn ends on the provider's limit; ZeroSub has nobody to carry it on.
    const agent = fake.agents.get(manual.threadId)!;
    await turnEnds(manual.threadId, null, "failed", "You've hit your weekly limit · resets Dec 28, 8am");
    Object.assign(agent, { status: "error", lastError: "You've hit your weekly limit · resets Dec 28, 8am", updatedAt: new Date().toISOString() });
    const next = make("Next");

    await relay!.reconcileNow();
    // The dead session does not hold the project: Next is given out under the limit of one.
    expect(fake.created.filter((c) => executorsOn(next.key, c))).toHaveLength(1);
    // Within the grace the task is left for a continuation that may still come.
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(relay!.state.listResumes()).toEqual([]);

    shift = 11 * 60_000;
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    const wip = store.tasks.listComments(work.id).find((c) => c.body.startsWith("Промежуточно"))!;
    expect(relay!.state.listResumes()).toEqual([expect.objectContaining({ taskId: work.id, reason: "orphan", workspaceId: manual.workspaceId, reportCommentId: wip.id })]);
    // The session in error is archived: the duty's «лимит сброшен» does not wake it beside the next executor.
    expect(fake.archivedAgents).toContain(manual.threadId);
    expect(fake.archivedWorkspaces).not.toContain(manual.workspaceId);
    expect(relayComments(work.id).some((b) => b.startsWith("Эстафета: у задачи нет живого исполнителя с ") && b.includes(`агент ${manual.threadId} (claude) в ошибке — лимит провайдера`))).toBe(true);
    const line = relay!.state.listEvents({ type: "error" }).find((e) => e.text.includes("без живого исполнителя"))!;
    expect(line).toMatchObject({ taskId: work.id, taskKey: work.key });
    // Said once: the next pass does not repeat it.
    await relay!.reconcileNow();
    expect(relay!.state.listEvents({ type: "error" }).filter((e) => e.text.includes("без живого исполнителя"))).toHaveLength(1);
    // Next holds the one place of the project: the continuation waits for it.
    expect(fake.created.filter((c) => executorsOn(work.key, c))).toHaveLength(0);

    // Next reported and its check accepted it: the place is free, the continuation starts in the task's workspace.
    const nextExec = fake.created.find((c) => executorsOn(next.key, c))!;
    await agentSays(nextExec.agentId, next.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: next.id, status: "in_review", authorName: `agent (${nextExec.agentId})` });
    await turnEnds(nextExec.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий") && c.prompt.includes(`Задача ${next.key},`))!;
    expect(reviewer).toBeDefined();
    await agentSays(reviewer.agentId, next.id, "Всё сходится.\nВердикт: принято");
    await turnEnds(reviewer.agentId);
    for (const handoff of fake.created.filter((c) => c.prompt.includes("Ты передающий"))) await turnEnds(handoff.agentId, "Очередь ясна.\nПервой: нет");
    await relay!.reconcileNow();
    expect(store.tasks.getTask(next.id)?.status).toBe("done");
    const carried = fake.created.filter((c) => executorsOn(work.key, c));
    expect(carried).toHaveLength(1);
    expect(carried[0]!.workspaceId).toBe(manual.workspaceId);
    expect(carried[0]!.prompt).toContain("Продолжение: прошлый исполнитель упал");
    expect(carried[0]!.prompt).toContain(`Отчёт прошлого исполнителя — комментарий ${wip.id}`);
    expect(carried[0]!.prompt).toContain("Рабочее место и ветка те же");
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text === `Запущен «Dev» (claude) на ${work.key} (продолжение: прошлый исполнитель упал) — заготовка проекта PLG.`)).toBe(true);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(relay!.state.listResumes()).toEqual([]);
  });

  it("PLG-140: the daemon started again with the app — the executor's session closed with it goes back to the queue on the first pass, is carried on in its workspace at once, and does not count against the task's runs of the day", async () => {
    const { make } = board();
    const work = make("Work");
    let shift = 0;
    // One run a day per task: the killed run would leave none.
    await writeConfig({ limits: { runsPerTaskPerDay: 1 } });
    start({ now: () => Date.now() + shift });
    await relay!.reconcileNow();
    const first = fake.created.find((c) => executorsOn(work.key, c))!;
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");

    // The app starts again (29.12 01:07): the daemon closes the agent at work, the relay starts with it.
    relay!.stop();
    relay = null;
    fake.agents.get(first.agentId)!.status = "closed";
    shift = 60_000;
    start({ now: () => Date.now() + shift });
    await relay!.reconcileNow();
    // The first pass: back in Todo as a continuation — not 11–29 minutes later by the PLG-110 rule.
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(relay!.state.listRunsOfAgent(first.agentId)).toEqual([expect.objectContaining({ outcome: "silent", detail: "сессия закрыта перезапуском демона" })]);
    expect(relay!.state.listResumes()).toEqual([expect.objectContaining({ taskId: work.id, reason: "restart", workspaceId: first.workspaceId })]);
    expect(relay!.state.listEvents({ type: "status" }).some((e) => e.taskId === work.id && e.text.startsWith(`${work.key}: демон перезапущен в `))).toBe(true);
    expect(relayComments(work.id).some((b) => b.startsWith("Эстафета: демон перезапущен в "))).toBe(true);
    expect(relayComments(work.id).some((b) => b.includes("без отчёта"))).toBe(false);
    // No report to hand off: the handoff is not woken by the killed run.
    expect(relay!.state.listUnhandedReports("factory").map((r) => r.agentId)).not.toContain(first.agentId);

    // The next pass: carried on in the same workspace although runsPerTaskPerDay is 1.
    await relay!.reconcileNow();
    const runs = fake.created.filter((c) => executorsOn(work.key, c));
    expect(runs).toHaveLength(2);
    expect(runs[1]!.workspaceId).toBe(first.workspaceId);
    expect(runs[1]!.prompt).toContain("Продолжение: демон Paseo перезапустили");
    expect(runs[1]!.prompt).toContain("Рабочее место и ветка те же");
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.includes(`на ${work.key} (продолжение: сессию закрыл перезапуск демона)`))).toBe(true);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(relay!.state.listEvents({ type: "sleep" }).filter((e) => e.text.includes("запусков исполнителя сегодня"))).toEqual([]);
  });

  it("PLG-140 review: a reload of the plugin restarts the relay, not the agents — an executor alive on the first pass after it and closed later is «закрыта без отчёта», counted against the day, not «демон перезапущен»", async () => {
    const { make } = board();
    const work = make("Work");
    let shift = 0;
    await writeConfig({ limits: { runsPerTaskPerDay: 1 } });
    start({ now: () => Date.now() + shift });
    await relay!.reconcileNow();
    const first = fake.created.find((c) => executorsOn(work.key, c))!;
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");

    // `paseo plugin update tasks`: the relay starts again, the agent works on.
    relay!.stop();
    relay = null;
    shift = 60_000;
    start({ now: () => Date.now() + shift });
    await relay!.reconcileNow();
    expect(relay!.state.listRunsOfAgent(first.agentId)).toEqual([expect.objectContaining({ endedAt: null })]);

    // An hour later the session closes without a report, while the relay runs.
    fake.agents.get(first.agentId)!.status = "closed";
    shift = 3_600_000;
    await relay!.reconcileNow();
    expect(relay!.state.listRunsOfAgent(first.agentId)).toEqual([expect.objectContaining({ outcome: "silent", detail: "сессия закрыта без отчёта" })]);
    expect(relay!.state.listResumes().filter((r) => r.reason === "restart")).toEqual([]);
    expect(relay!.state.listEvents({ type: "status" }).some((e) => e.text.includes("демон перезапущен"))).toBe(false);
    expect(relayComments(work.id).some((b) => b.includes("демон перезапущен"))).toBe(false);
    // The run counts against runsPerTaskPerDay (decide.ts dayRuns skips only wasNoWork).
    expect(relay!.state.listRunsOfAgent(first.agentId).map(wasNoWork)).toEqual([false]);
  });

  // PLG-95: a reviewer's session ZeroSub carried on in the reviewer's own copy.
  const CODEX_OUT = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at Dec 30th, 2026 12:04 AM.";
  const reviewedInCopy = async () => {
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    await writeFile(join(tempDir, ".gitignore"), "review-copies/\n*.db*\nrelay.json\n");
    sh(tempDir, "init", "-q");
    await writeFile(join(tempDir, "README.md"), "v1");
    sh(tempDir, "add", "README.md");
    sh(tempDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "v1");
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start({ now: () => Date.now() + shift });
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    const copyDir = fake.workspaces.get(reviewer.workspaceId)!.dir;
    expect(copyDir.startsWith(join(tempDir, "review-copies"))).toBe(true);
    const failedRun = relay!.state.listOpenRuns().find((r) => r.role === "reviewer")!;
    expect(failedRun.reviewCopy).not.toBeNull();
    return { work, reviewer, copyDir, failedRun };
  };
  const reviewersOf = () => fake.created.filter((c) => c.prompt.includes("Ты проверяющий"));
  let shift = 0;
  beforeEach(() => {
    shift = 0;
  });

  it("PLG-95: the check stopped on the account's limit and ZeroSub carried it on in the reviewer's copy — no second check, the copy passes to the continuation's run, its verdict closes the task", async () => {
    const { work, reviewer, copyDir, failedRun } = await reviewedInCopy();
    await turnEnds(reviewer.agentId, null, "failed", CODEX_OUT);
    const continuation = zeroSubContinues(reviewer, work.key, work.title);
    continuation.provider = "claude";

    await relay!.reconcileNow();
    expect(reviewersOf()).toHaveLength(1); // no retry beside it
    const runs = relay!.state.listRunsForTask(work.id).filter((r) => r.role === "reviewer");
    expect(runs.map((r) => [r.agentId, r.outcome, r.reason])).toEqual([
      [reviewer.agentId, "failed", null],
      [continuation.id, null, `continuation:${failedRun.id}`],
    ]);
    // The copy and the head that guards it are the continuation's run's now.
    expect(runs[1]).toMatchObject({ workspaceId: reviewer.workspaceId, provider: "claude", attempt: 1, headBefore: failedRun.headBefore, headRef: failedRun.headRef, reviewCopy: failedRun.reviewCopy });
    expect(runs[0]!.reviewCopy).toBeNull();
    expect(existsSync(copyDir)).toBe(true);
    expect(fake.archivedAgents).not.toContain(reviewer.agentId);
    expect(fake.archivedWorkspaces).not.toContain(reviewer.workspaceId);
    expect(store.tasks.listTaskThreads(work.id).map((t) => t.threadId)).toContain(continuation.id);
    expect(relay!.state.listEvents({ type: "launch" }).find((e) => e.text.includes("продолжение сбойной сессии"))).toMatchObject({
      taskId: work.id,
      text: `${work.key}: продолжение сбойной сессии — агент ${continuation.id} (claude) продолжает проверяющего ${reviewer.agentId.slice(0, 8)} в его копии; это та же проверка, вердикт — от продолжения, повтор не запускается.`,
    });

    // The next passes while it checks: nothing new, the copy stays.
    await relay!.reconcileNow();
    expect(reviewersOf()).toHaveLength(1);
    expect(existsSync(copyDir)).toBe(true);

    // Its verdict: the usual way — Done, the continuation and the copy go.
    await agentSays(continuation.id, work.id, "Проверил в копии, тесты зелёные.\nВердикт: принято");
    await turnEnds(continuation.id);
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("done");
    expect(relay!.state.listRunsForTask(work.id).at(-1)).toMatchObject({ agentId: continuation.id, outcome: "accepted" });
    expect(fake.archivedAgents).toContain(continuation.id);
    expect(existsSync(copyDir)).toBe(false);
    expect(reviewersOf()).toHaveLength(1);
  });

  it("PLG-95: the pass came before the continuation — the failed check keeps its agent and copy for ZeroSub, the continuation then gets the run and keeps the copy", async () => {
    const { work, reviewer, copyDir, failedRun } = await reviewedInCopy();
    await turnEnds(reviewer.agentId, null, "failed", CODEX_OUT);
    shift = FAILED_TURN_SETTLE_MS + 1_000; // no turn followed in the same agent (PLG-234)
    await relay!.reconcileNow(); // only the failure is seen
    expect(relay!.state.getRun(failedRun.id)).toMatchObject({ outcome: "failed" });
    expect(fake.archivedAgents).not.toContain(reviewer.agentId);
    expect(existsSync(copyDir)).toBe(true);
    const continuation = zeroSubContinues(reviewer, work.key, work.title);
    await relay!.reconcileNow(); // a pass start cleans copies left over: this one waits; then the continuation is seen
    expect(existsSync(copyDir)).toBe(true);
    expect(reviewersOf()).toHaveLength(1);
    expect(relay!.state.listOpenRuns().find((r) => r.taskId === work.id)).toMatchObject({ role: "reviewer", agentId: continuation.id, reviewCopy: failedRun.reviewCopy });
    expect(relay!.state.getRun(failedRun.id)!.reviewCopy).toBeNull();
    // Long after: the copy is the open run's, nothing cleans it.
    shift = 10 * 60_000;
    await relay!.reconcileNow();
    expect(existsSync(copyDir)).toBe(true);
    expect(reviewersOf()).toHaveLength(1);
  });

  it("PLG-95: the pass comes after the wait (a slow pass, a restart) while the continuation works — its copy and workspace stay, the continuation gets the run", async () => {
    const { work, reviewer, copyDir, failedRun } = await reviewedInCopy();
    await turnEnds(reviewer.agentId, null, "failed", CODEX_OUT);
    await relay!.reconcileNow(); // only the failure is seen
    const continuation = zeroSubContinues(reviewer, work.key, work.title);
    shift = 3 * 60_000; // the wait is over before the next pass
    await relay!.reconcileNow();
    expect(existsSync(copyDir)).toBe(true);
    expect(fake.archivedWorkspaces).not.toContain(reviewer.workspaceId);
    expect(reviewersOf()).toHaveLength(1);
    expect(relay!.state.listOpenRuns().find((r) => r.taskId === work.id)).toMatchObject({ role: "reviewer", agentId: continuation.id, reviewCopy: failedRun.reviewCopy });
    expect(relay!.state.getRun(failedRun.id)!.reviewCopy).toBeNull();
    shift = 10 * 60_000;
    await relay!.reconcileNow();
    expect(existsSync(copyDir)).toBe(true);
    expect(reviewersOf()).toHaveLength(1);
  });

  it("PLG-95: no continuation came — after the wait the failed reviewer and its copy go to the archive", async () => {
    const { reviewer, copyDir } = await reviewedInCopy();
    await turnEnds(reviewer.agentId, null, "failed", CODEX_OUT);
    fake.agents.get(reviewer.agentId)!.status = "error";
    shift = FAILED_TURN_SETTLE_MS + 1_000; // no turn followed in the same agent (PLG-234)
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(existsSync(copyDir)).toBe(true);
    expect(fake.archivedAgents).not.toContain(reviewer.agentId);
    shift = 3 * 60_000;
    await relay!.reconcileNow();
    expect(existsSync(copyDir)).toBe(false);
    expect(fake.archivedWorkspaces).toContain(reviewer.workspaceId);
    expect(fake.archivedAgents).toContain(reviewer.agentId);
  });

  it("PLG-95: an agent started by hand on the task stopped on its limit and ZeroSub carried it on — the task is busy, no executor of the relay starts on it, the continuation is a session of the card", async () => {
    const { make } = board();
    const work = make("Work");
    const other = make("Other");
    await writeConfig({ concurrency: 3 }, { maxAgents: 4 });
    start();
    // By hand (or the Telegram bridge on the owner's answer): attached to the task, no run of the relay.
    const dev = store.tasks.listPresets().find((p) => p.name === "Dev")!;
    const manual = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    // The owner put the task back in Todo; the session ran out on its account and ZeroSub carried it on.
    store.tasks.updateTask(work.id, { status: "todo" });
    Object.assign(fake.agents.get(manual.threadId)!, { status: "error", lastError: CREDIT });
    const continuation = zeroSubContinues({ agentId: manual.threadId, workspaceId: manual.workspaceId! }, work.key, work.title);

    await relay!.reconcileNow();
    // Work is not given out twice; PLG works in its shared folder, so Other waits for the writer too.
    expect(fake.created.filter((c) => executorsOn(work.key, c))).toHaveLength(0);
    expect(fake.created.filter((c) => executorsOn(other.key, c))).toHaveLength(0);
    expect(store.tasks.listTaskThreads(work.id).map((t) => t.threadId)).toEqual(expect.arrayContaining([manual.threadId, continuation.id]));
    expect(relay!.state.listEvents({ type: "note" }).filter((e) => e.text.includes("запущенного не эстафетой"))).toEqual([
      expect.objectContaining({ taskId: work.id, text: `${work.key}: продолжение сбойной сессии — агент ${continuation.id} (codex) продолжает агента ${manual.threadId}, запущенного не эстафетой; считаю работой по задаче, второго исполнителя нет.` }),
    ]);
    // The next pass: a session of the card, at work — the same, said once.
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => executorsOn(work.key, c) || executorsOn(other.key, c))).toHaveLength(0);
    expect(relay!.state.listEvents({ type: "note" }).filter((e) => e.text.includes("запущенного не эстафетой"))).toHaveLength(1);
    // It ended its turn: the folder is free, the queue goes on as usual.
    continuation.status = "idle";
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => executorsOn(work.key, c) || executorsOn(other.key, c))).toHaveLength(1);
  });

  it("PLG-35: the executor waits until a time — out of the queue until then, at the time `waiting` goes by itself and a continuation starts in its workspace", async () => {
    const { make } = board();
    const work = make("Work", "todo", "high");
    await writeConfig();
    let shift = 0;
    start({ now: () => Date.now() + shift });
    const endHandoffs = async () => {
      for (const h of fake.created.filter((c) => c.prompt.includes("Ты передающий"))) {
        if (fake.agents.get(h.agentId)?.status === "running") await turnEnds(h.agentId, "Очередь ясна.\nПервой: нет");
      }
    };

    await relay!.reconcileNow();
    const old = fake.created.find((c) => executorsOn(work.key, c))!;
    expect(old).toBeDefined();
    // As PLG-28: done but a day of watching the feed is left — the executor waits until a time and ends.
    await agentSays(old.agentId, work.id, "Передаю: ветка fix/x, коммит abc; осталось сутки наблюдения в ленте.\nПредлагаю следующим: нет");
    const waited = await runTasksCli(["update", work.key, "--wait-until", "22h", "--reason", "сутки наблюдения в ленте"], store, domain, { threadId: old.agentId });
    expect(waited.exitCode).toBe(0);
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    await turnEnds(old.agentId);
    await relay!.reconcileNow();
    expect(relay!.state.listRunsForTask(work.id).find((r) => r.agentId === old.agentId)).toMatchObject({ outcome: "waiting", detail: "ждёт срока" });
    // The board's mark reads the time.
    const marks = (await server.call("tasks.relay_waits")) as { waits: { taskId: string; until: string; timeZone: string }[] };
    expect(marks.waits).toEqual([expect.objectContaining({ taskId: work.id, reason: "сутки наблюдения в ленте" })]);

    // Before the time: nobody is started on it, however many passes.
    await endHandoffs();
    shift = 21 * 3_600_000;
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => executorsOn(work.key, c))).toHaveLength(1);
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual(["waiting"]);

    // The time has come: the label goes, the task says so, the feed too; then the continuation.
    shift = 23 * 3_600_000;
    await relay!.reconcileNow();
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual([]);
    expect(relayComments(work.id).some((b) => b.startsWith("Дождалась срока ") && b.includes("(сутки наблюдения в ленте)"))).toBe(true);
    expect(relay!.state.listEvents({ type: "status" }).some((e) => e.taskKey === work.key && e.text.includes("дождалась срока"))).toBe(true);
    expect(relay!.state.listWaits()).toEqual([]);
    await endHandoffs();
    await relay!.reconcileNow();
    await endHandoffs();
    await relay!.reconcileNow();
    const carried = fake.created.filter((c) => executorsOn(work.key, c)).slice(1);
    expect(carried).toHaveLength(1);
    expect(carried[0]!.workspaceId).toBe(old.workspaceId);
    expect(carried[0]!.prompt).toContain("Продолжение: дождались срока ожидания.");
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.startsWith(`Запущен «Dev» (claude) на ${work.key} (продолжение: дождались срока ожидания)`))).toBe(true);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
  });

  // PLG-136: the handoff's, the product's (the lead's, the director's) session ZeroSub carried on.
  it("PLG-136: the handoff stopped on the account's limit and ZeroSub carried it on — no retry beside it, the continuation's run is the handoff's and its «Первой:» the choice", async () => {
    const { home } = board();
    const plan = join(tempDir, "goals.md");
    await writeFile(plan, "# Цели\n");
    await writeConfig({ planFile: plan });
    start();
    await relay!.reconcileNow();
    const handoffs = () => fake.created.filter((c) => c.prompt.includes("Ты передающий"));
    const first = handoffs()[0]!;
    const failed = relay!.state.listOpenRuns().find((r) => r.role === "handoff")!;
    await turnEnds(first.agentId, null, "failed", CREDIT);
    fake.agents.get(first.agentId)!.status = "error";
    const continuation = zeroSubContinues(first, home.key, home.title);

    await relay!.reconcileNow(); // the pass that sees the failure
    expect(handoffs()).toHaveLength(1); // no retry
    const runs = relay!.state.listRunsForTask(home.id).filter((r) => r.role === "handoff");
    expect(runs.map((r) => [r.agentId, r.outcome, r.reason])).toEqual([
      [first.agentId, "failed", failed.reason],
      [continuation.id, null, failed.reason],
    ]);
    expect(runs[1]).toMatchObject({ role: "handoff", attempt: 1, startedAt: continuation.createdAt });
    expect(store.tasks.listTaskThreads(home.id).map((t) => t.threadId)).toContain(continuation.id);
    expect(fake.archivedAgents).not.toContain(first.agentId);
    expect(relay!.state.listEvents({ type: "launch" }).find((e) => e.text.includes("продолжение сбойной сессии"))!.text).toBe(
      `${home.key}: продолжение сбойной сессии — агент ${continuation.id} (codex) продолжает передающего ${first.agentId.slice(0, 8)}; это тот же ход, строка «Первой:» — от продолжения, повтор не запускается.`,
    );
    await relay!.reconcileNow();
    expect(handoffs()).toHaveLength(1);

    // Its answer is the handoff's: the run closes with the choice, the continuation goes to the archive.
    await turnEnds(continuation.id, "Посмотрел план.\nПервой: нет — новых задач нет");
    await relay!.reconcileNow();
    expect(relay!.state.listRunsForTask(home.id).at(-1)).toMatchObject({ agentId: continuation.id, outcome: "choice", suggestion: "нет" });
    expect(fake.archivedAgents).toContain(continuation.id);
    await relay!.reconcileNow();
    expect(handoffs()).toHaveLength(1);
  });

  it("PLG-136: the product stopped on its limit while answering a question and ZeroSub carried it on — no second product, the continuation's run keeps the questions, its answer closes the turn", async () => {
    const { project, make } = board();
    preset("Product", "claude");
    const q = make("Question", "on_hold");
    const label = store.tasks.createLabel({ projectId: project.id, name: "question", color: "gray" });
    domain.updateTask({ taskId: q.id, labelIds: [label.id], authorName: "agent (exec)" });
    await domain.createComment({ taskId: q.id, body: "Вопрос: экспорт в CSV или в XLSX?", notify: false, kind: "agent", authorName: "agent (exec)", threadId: "exec" });
    await writeConfig({ product: { preset: "Product" } });
    start();
    await relay!.reconcileNow();
    const products = () => fake.created.filter((c) => c.prompt.includes("Ты — продакт PLG"));
    const first = products()[0]!;
    const failed = relay!.state.listOpenRuns().find((r) => r.role === "product")!;
    await turnEnds(first.agentId, null, "failed", CREDIT);
    fake.agents.get(first.agentId)!.status = "error";
    const continuation = zeroSubContinues(first, q.key, q.title);

    await relay!.reconcileNow();
    expect(products()).toHaveLength(1);
    const runs = relay!.state.listRunsForTask(q.id);
    expect(runs.map((r) => [r.role, r.agentId, r.outcome, r.reason])).toEqual([
      ["product", first.agentId, "failed", failed.reason],
      ["product", continuation.id, null, failed.reason],
    ]);
    expect(store.tasks.getTask(q.id)!.status).toBe("on_hold");
    expect(fake.archivedAgents).not.toContain(first.agentId);
    expect(relay!.state.listEvents({ type: "error" }).filter((e) => e.text.includes("не справился"))).toEqual([]);
    await relay!.reconcileNow();
    expect(products()).toHaveLength(1);

    await agentSays(continuation.id, q.id, "Продакт: CSV, XLSX не нужен.");
    await turnEnds(continuation.id);
    await relay!.reconcileNow();
    expect(relay!.state.listRunsForTask(q.id).at(-1)).toMatchObject({ agentId: continuation.id, outcome: "reported" });
    expect(fake.archivedAgents).toContain(continuation.id);
    expect(products()).toHaveLength(1);
  });

  it("PLG-111: the executor stopped with «Ждёт», the product comments with --notify and takes waiting off — the old session is not woken; the queue gives the task out as a continuation in its workspace", async () => {
    const { project, make } = board();
    const work = make("Work", "todo", "high");
    const next = make("Next");
    const waitingLabel = store.tasks.createLabel({ projectId: project.id, name: "waiting", color: "gray" });
    await writeConfig({ concurrency: 2, projectLimits: { PLG: { executors: 1 } } }, { maxAgents: 4 });
    start();
    const endHandoffs = async () => {
      for (const h of fake.created.filter((c) => c.prompt.includes("Ты передающий"))) {
        if (fake.agents.get(h.agentId)?.status === "running") await turnEnds(h.agentId, "Очередь ясна.\nПервой: нет");
      }
    };

    await relay!.reconcileNow();
    const old = fake.created.find((c) => executorsOn(work.key, c))!;
    expect(old).toBeDefined();
    // As DST-47 at 10:21: «Ждёт …», Todo + waiting, the turn ends.
    await agentSays(old.agentId, work.id, `Ждёт ${next.key}: нужен общий интерфейс из ${next.key}.`);
    domain.updateTask({ taskId: work.id, status: "todo", labelIds: [waitingLabel.id], authorName: `agent (${old.agentId})` });
    await turnEnds(old.agentId);
    await relay!.reconcileNow();
    const closedRun = relay!.state.listRunsForTask(work.id).find((r) => r.agentId === old.agentId)!;
    expect(closedRun).toMatchObject({ outcome: "waiting", detail: "ждёт другую задачу" });
    await endHandoffs();
    await relay!.reconcileNow();
    // The place of the project goes to Next.
    const nextExec = fake.created.find((c) => executorsOn(next.key, c))!;
    expect(nextExec).toBeDefined();

    // As 14:05: the product (an agent outside the relay's runs on this task) comments with --notify and takes waiting off.
    const sentBefore = fake.sent.length;
    const { comment } = await domain.createComment(
      { taskId: work.id, body: "Продакт: начинай от integration/android, метку waiting снимаю.", notify: true, kind: "agent", authorName: "agent (product)", threadId: "product", awaitDelivery: true },
      fake.paseo as never,
    );
    domain.updateTask({ taskId: work.id, labelIds: [], authorName: "agent (product)" });
    // Nobody is woken: not the old session, not anyone else.
    expect(fake.sent.slice(sentBefore)).toEqual([]);
    expect(store.tasks.listComments(work.id).find((c) => c.id === comment.id)?.notifiedCount).toBe(0);
    const held = relay!.state.listEvents({ type: "note" }).find((e) => e.text.includes("не передан агенту"))!;
    expect(held).toMatchObject({ taskId: work.id, taskKey: work.key });
    expect(held.text).toContain(`комментарий от agent (product) не передан агенту ${old.agentId} — его запуск (исполнитель) закрыт`);

    await relay!.reconcileNow();
    const wait = store.tasks.listComments(work.id).find((c) => c.body.startsWith("Ждёт"))!;
    expect(relay!.state.listResumes()).toEqual([expect.objectContaining({ taskId: work.id, reason: "waiting", workspaceId: old.workspaceId, reportCommentId: wait.id })]);
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.taskKey === work.key && e.text.startsWith(`${work.key}: дождались блокирующих задач`))).toBe(true);
    // The limit of one is Next's: the task waits in Todo for its turn, nobody works on it outside the relay.
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(fake.created.filter((c) => executorsOn(work.key, c))).toHaveLength(1);

    // Next is done: the queue gives the task out — a continuation in the old workspace.
    await agentSays(nextExec.agentId, next.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: next.id, status: "in_review", authorName: `agent (${nextExec.agentId})` });
    await turnEnds(nextExec.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий") && c.prompt.includes(`Задача ${next.key},`))!;
    await agentSays(reviewer.agentId, next.id, "Всё сходится.\nВердикт: принято");
    await turnEnds(reviewer.agentId);
    await endHandoffs();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(store.tasks.getTask(next.id)?.status).toBe("done");
    const carried = fake.created.filter((c) => executorsOn(work.key, c)).slice(1);
    expect(carried).toHaveLength(1);
    expect(carried[0]!.agentId).not.toBe(old.agentId);
    expect(carried[0]!.workspaceId).toBe(old.workspaceId);
    expect(carried[0]!.prompt).toContain("Продолжение: дождались блокирующих задач.");
    expect(carried[0]!.prompt).toContain(`Отчёт прошлого исполнителя — комментарий ${wait.id}`);
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text === `Запущен «Dev» (claude) на ${work.key} (продолжение: дождались блокирующих задач) — заготовка проекта PLG.`)).toBe(true);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    expect(relay!.state.listResumes()).toEqual([]);

    // The old session was never woken.
    expect(fake.sent.filter(([id]) => id === old.agentId)).toEqual([]);
  });

  it("PLG-157 (§20 п. 30, 32, 33): the executor calls block, its run closes as waiting; the blocker gets its priority; the blocker Done → «Дождалась», the task is carried on in the same workspace", async () => {
    const { make } = board();
    const work = make("Work", "todo", "high");
    const next = make("Next", "backlog");
    await writeConfig({ concurrency: 2 }, { maxAgents: 4 });
    start();
    const endHandoffs = async () => {
      for (const h of fake.created.filter((c) => c.prompt.includes("Ты передающий"))) {
        if (fake.agents.get(h.agentId)?.status === "running") await turnEnds(h.agentId, "Очередь ясна.\nПервой: нет");
      }
    };
    await relay!.reconcileNow();
    await endHandoffs();
    await relay!.reconcileNow();
    const old = fake.created.find((c) => executorsOn(work.key, c))!;
    expect(old).toBeDefined();

    const blocked = await runTasksCli(["block", work.key, "--by", next.key, "--reason", "нужен API из Next"], store, domain, { threadId: old.agentId });
    expect(blocked.exitCode, blocked.stderr).toBe(0);
    await agentSays(old.agentId, work.id, `Передаю: ветка feat/work, осталось подключить API.\nПредлагаю следующим: ${next.key}`);
    await turnEnds(old.agentId);
    expect(store.tasks.getTask(next.id)?.priority).toBe("high");
    await relay!.reconcileNow();
    expect(relay!.state.listRunsForTask(work.id).find((r) => r.agentId === old.agentId)).toMatchObject({ outcome: "waiting", detail: "ждёт другую задачу" });
    await endHandoffs();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => executorsOn(work.key, c))).toHaveLength(1);

    // Next is Done (by hand here): the watch settles at once, the pass carries the task on.
    domain.updateTask({ taskId: next.id, status: "done", authorName: "You" });
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual([]);
    expect(store.tasks.listComments(work.id).some((c) => c.body.startsWith(`Дождалась ${next.key}:`))).toBe(true);
    await relay!.reconcileNow();
    await endHandoffs();
    await relay!.reconcileNow();
    const carried = fake.created.filter((c) => executorsOn(work.key, c)).slice(1);
    expect(carried).toHaveLength(1);
    expect(carried[0]!.workspaceId).toBe(old.workspaceId);
    expect(carried[0]!.prompt).toContain("Продолжение: дождались блокирующих задач.");
    expect(relay!.state.listEvents({ type: "status" }).some((e) => e.taskKey === work.key && e.text.startsWith(`${work.key}: дождалась блокирующих задач (все Done)`))).toBe(true);
  });

  for (const end of ["canceled", "removed"] as const) {
    it(`PLG-157 review 2 (§20 п. 35): one blocker ${end}, the other Done — \`rethink\` stays; the handoff takes it off → the executor is carried on in its workspace as a rethink`, async () => {
      const { make } = board();
      const work = make("Work", "todo", "high");
      const b = make("B", "backlog");
      const c = make("C", "backlog");
      await writeConfig({ concurrency: 2 }, { maxAgents: 4 });
      start();
      const endHandoffs = async () => {
        for (const h of fake.created.filter((x) => x.prompt.includes("Ты передающий"))) {
          if (fake.agents.get(h.agentId)?.status === "running") await turnEnds(h.agentId, "Очередь ясна.\nПервой: нет");
        }
      };
      await relay!.reconcileNow();
      await endHandoffs();
      await relay!.reconcileNow();
      const old = fake.created.find((x) => executorsOn(work.key, x))!;
      expect(old).toBeDefined();
      expect((await runTasksCli(["block", work.key, "--by", b.key, "--by", c.key, "--reason", "нужны B и C"], store, domain, { threadId: old.agentId })).exitCode).toBe(0);
      await agentSays(old.agentId, work.id, "Передаю: ветка feat/work, осталось подключить B и C.\nПредлагаю следующим: нет");
      await turnEnds(old.agentId);
      await relay!.reconcileNow();
      await endHandoffs();

      if (end === "canceled") domain.updateTask({ taskId: b.id, status: "canceled", authorName: "You" });
      else await domain.deleteTask({ taskId: b.id });
      domain.updateTask({ taskId: c.id, status: "done", authorName: "You" });
      const names = () => store.tasks.listLabelsForTask(work.id).map((l) => l.name).sort();
      expect(names()).toEqual(["rethink"]);
      expect(store.tasks.listComments(work.id).some((x) => x.body.includes("все блокирующие задачи Done"))).toBe(false);
      await relay!.reconcileNow();
      await endHandoffs();
      await relay!.reconcileNow();
      // Not given out while `rethink` is on.
      expect(fake.created.filter((x) => executorsOn(work.key, x))).toHaveLength(1);
      expect(relay!.state.listEvents({ type: "status" }).some((e) => e.taskKey === work.key && e.text.includes(end === "canceled" ? "блокирующую задачу отменили" : "блокирующую задачу удалили"))).toBe(true);
      expect(relay!.state.listEvents({ type: "status" }).some((e) => e.taskKey === work.key && e.text.includes("все Done"))).toBe(false);

      // The handoff triaged it: `rethink` off → the old executor's continuation, as a rethink.
      domain.updateTask({ taskId: work.id, labelIds: [], authorName: "agent (handoff)" });
      await relay!.reconcileNow();
      await endHandoffs();
      await relay!.reconcileNow();
      const carried = fake.created.filter((x) => executorsOn(work.key, x)).slice(1);
      expect(carried).toHaveLength(1);
      expect(carried[0]!.workspaceId).toBe(old.workspaceId);
      expect(carried[0]!.prompt).toContain("Продолжение: блокирующую задачу отменили или удалили — пересмотри задачу");
    });
  }

  it("PLG-157 (§20 п. 36): without relay.json the watch still settles — `waiting` off when the blocker is Done", async () => {
    const { make } = board();
    const work = make("Work");
    const next = make("Next");
    start();
    expect((await runTasksCli(["block", work.key, "--by", next.key, "--reason", "r"], store, domain, {})).exitCode).toBe(0);
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual(["waiting"]);
    domain.updateTask({ taskId: next.id, status: "done" });
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual([]);
    expect(await server.call("tasks.blocks")).toEqual({ blocks: [] });
  });

  it("PLG-111: a comment for an agent of a closed run goes to the one at work on the task — after «вернуть», not to the reviewer but to the continuation", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Готово.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.provider.startsWith("codex"))!;
    await agentSays(reviewer.agentId, work.id, "- нет теста на пустой ввод\nВердикт: вернуть");
    await turnEnds(reviewer.agentId);
    await relay!.reconcileNow();
    const handoff = fake.created.find((c) => c.agentId !== executor.agentId && c.agentId !== reviewer.agentId)!;
    await turnEnds(handoff.agentId, "Первой: нет");
    // Between the verdict and the continuation nobody of the relay works on the task: the comment waits in the task.
    const early = await domain.createComment({ taskId: work.id, body: "Владелец: и про пустой ввод в README.", notify: true, kind: "user", authorName: "You", awaitDelivery: true }, fake.paseo as never);
    expect(fake.sent).toEqual([]);
    expect(store.tasks.listComments(work.id).find((c) => c.id === early.comment.id)?.notifiedCount).toBe(0);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const again = fake.created.at(-1)!;
    expect(again.prompt).toContain("Продолжение: проверяющий вернул задачу на доработку.");
    // The continuation is at work: the next comment (latest agent comment — the reviewer's) goes to it.
    const late = await domain.createComment({ taskId: work.id, body: "Владелец: ещё одно уточнение.", notify: true, kind: "user", authorName: "You", awaitDelivery: true }, fake.paseo as never);
    expect(fake.sent.filter(([id]) => id === reviewer.agentId || id === executor.agentId)).toEqual([]);
    expect(fake.sent.filter(([id, text]) => id === again.agentId && text.startsWith(`New comment on task ${work.key} from You: Владелец: ещё одно уточнение.`))).toHaveLength(1);
    expect(store.tasks.listComments(work.id).find((c) => c.id === late.comment.id)?.notifiedCount).toBe(1);
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.text.includes(`передан агенту ${again.agentId}, который сейчас работает на задаче (исполнитель), а не агенту ${reviewer.agentId} закрытого запуска (проверяющий`))).toBe(true);
  });

  it("PLG-229: the executor comments with --notify in its own task after a closed run's comment — not back to itself, not to the closed session, and the feed does not say nobody is at work", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    // As PLG-227 at 17:39: the latest agent comment on the task is of a session whose run is closed (the product's).
    const execRun = relay!.state.listOpenRuns().find((r) => r.agentId === executor.agentId)!;
    const product = "product-plg229";
    const productRun = relay!.state.insertRun({ chainId: execRun.chainId, role: "product", taskId: work.id, agentId: product });
    await agentSays(product, work.id, "Продакт: делай по плану.");
    relay!.state.closeRun(productRun.id, "reported");
    const sentBefore = fake.sent.length;
    const { comment } = await domain.createComment(
      { taskId: work.id, body: "Принял: делаю по плану.", notify: true, kind: "agent", authorName: `agent (${executor.agentId})`, threadId: executor.agentId, awaitDelivery: true },
      fake.paseo as never,
    );
    expect(fake.sent.slice(sentBefore)).toEqual([]);
    expect(store.tasks.listComments(work.id).find((c) => c.id === comment.id)?.notifiedCount).toBe(0);
    const notes = relay!.state.listEvents({ type: "note" }).filter((e) => e.taskId === work.id);
    expect(notes.some((e) => e.text.includes("открытого запуска на задаче нет"))).toBe(false);
    const own = notes.find((e) => e.text.includes("автор сам работает на задаче"))!;
    expect(own.text).toContain(`комментарий от agent (${executor.agentId}) — автор сам работает на задаче (исполнитель, открытый запуск); самому себе и агенту ${product} закрытого запуска (продакт,`);
  });

  it("PLG-111: a task that waited is carried on once unblocked — runs closed before the fix too; not one waiting for people, not one still blocked", async () => {
    const { project, make } = board();
    const waitingLabel = store.tasks.createLabel({ projectId: project.id, name: "waiting", color: "gray" });
    const legacy = make("Legacy");
    const people = make("People");
    const blocked = make("Blocked");
    domain.updateTask({ taskId: blocked.id, labelIds: [waitingLabel.id], authorName: "agent (x)" });
    // Live on 28.12: the DST-47 run closed «waiting» with no detail; On Hold without a question now says so.
    await writeConfig({ concurrency: 0 });
    start();
    const closeAs = (taskId: string, agentId: string, detail?: string) => {
      const r = relay!.state.insertRun({ chainId: "factory", role: "executor", taskId, agentId, workspaceId: `ws-${agentId}` });
      relay!.state.closeRun(r.id, "waiting", { ...(detail ? { detail } : {}), reportCommentId: `c-${agentId}` });
    };
    closeAs(legacy.id, "a-legacy");
    closeAs(people.id, "a-people", "ждёт людей (On Hold)");
    closeAs(blocked.id, "a-blocked", "ждёт другую задачу");
    await relay!.reconcileNow();
    expect(relay!.state.listResumes()).toEqual([expect.objectContaining({ taskId: legacy.id, reason: "waiting", workspaceId: "ws-a-legacy", reportCommentId: "c-a-legacy" })]);
    // Once: the next pass sees the resume row.
    await relay!.reconcileNow();
    expect(relay!.state.listEvents({ type: "note" }).filter((e) => e.text.startsWith(`${legacy.key}: дождались`))).toHaveLength(1);
    // Unblocked later: then.
    domain.updateTask({ taskId: blocked.id, labelIds: [], authorName: "agent (pm)" });
    await relay!.reconcileNow();
    expect(relay!.state.listResumes().map((r) => r.taskId).sort()).toEqual([legacy.id, blocked.id].sort());
  });

  it("PLG-111: a comment still wakes an agent the relay never ran, and anyone at all when the chain is a dry run", async () => {
    const { make } = board();
    const work = make("Work");
    const dev = store.tasks.listPresets().find((p) => p.name === "Dev")!;
    await writeConfig();
    start();
    // Started by hand: upstream delivers to it.
    const manual = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    await agentSays(manual.threadId, work.id, "Промежуточно.");
    const first = await domain.createComment({ taskId: work.id, body: "Уточнение.", notify: true, kind: "user", authorName: "You", awaitDelivery: true }, fake.paseo as never);
    expect(fake.sent.filter(([id]) => id === manual.threadId)).toHaveLength(1);
    expect(store.tasks.listComments(work.id).find((c) => c.id === first.comment.id)?.notifiedCount).toBe(1);

    // A closed run of the relay on a dry-run chain: the relay only writes what it would do — upstream as is.
    const other = make("Other");
    await agentSays("agent-old", other.id, "Ждёт PLG-2: причина.");
    const run = relay!.state.insertRun({ chainId: "factory", role: "executor", taskId: other.id, agentId: "agent-old" });
    relay!.state.closeRun(run.id, "waiting", { detail: "ждёт другую задачу" });
    await writeConfig({ mode: "dry-run" });
    await domain.createComment({ taskId: other.id, body: "Можно.", notify: true, kind: "user", authorName: "You", awaitDelivery: true }, fake.paseo as never);
    expect(fake.sent.filter(([id]) => id === "agent-old")).toHaveLength(1);
    // Live again: the same comment is held.
    await writeConfig();
    await domain.createComment({ taskId: other.id, body: "Можно.", notify: true, kind: "user", authorName: "You", awaitDelivery: true }, fake.paseo as never);
    expect(fake.sent.filter(([id]) => id === "agent-old")).toHaveLength(1);
    // Stopped: the wrapper is gone.
    relay!.stop();
    relay = null;
    await domain.createComment({ taskId: other.id, body: "Можно.", notify: true, kind: "user", authorName: "You", awaitDelivery: true }, fake.paseo as never);
    expect(fake.sent.filter(([id]) => id === "agent-old")).toHaveLength(2);
  });

  it("PLG-235: two director sessions commented, the second asked the owner — his answer (--to-agent) wakes only it; it is gone — exactly one session", async () => {
    const { make } = board();
    const work = make("DST-63", "on_hold");
    await writeConfig();
    start();
    // The director's passes are not relay runs: sessions of a schedule, idle between turns.
    const director = (id: string) => fake.agents.set(id, { id, status: "idle", provider: "claude", workspaceId: "hq", updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    director("dir-19");
    director("dir-14");
    // As 29.12: the 19:00 pass sent the question (paseo-telegram send), the 14:00 one wrote in the task after it.
    await agentSays("dir-19", work.id, "Директор: спросил владельца про телефон.");
    await agentSays("dir-14", work.id, "Директор: паспорт поправлен.");
    const saved = { PASEO_AGENT_ID: process.env.PASEO_AGENT_ID, BB_THREAD_ID: process.env.BB_THREAD_ID };
    delete process.env.PASEO_AGENT_ID; // the Telegram plugin's paseo-tasks is no agent
    delete process.env.BB_THREAD_ID;
    try {
      const r = await runTasksCli(["comment", work.key, "--notify", "--to-agent", "dir-19", "--json", "--body", "**Владелец ответил в Telegram** (бот компании)\n\n> готов"], store, domain);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).comment.notifiedCount).toBe(1);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }
    expect(fake.sent.map(([id]) => id)).toEqual(["dir-19"]);
    expect(fake.sent[0]![1]).toContain(`New comment on task ${work.key} from cli: **Владелец ответил в Telegram**`);

    // The 19:00 session is gone (archived): the answer wakes one session by the usual rule — the latest commenter.
    fake.agents.get("dir-19")!.archivedAt = new Date().toISOString();
    const again = await domain.createComment({ taskId: work.id, body: "**Владелец ответил в Telegram**\n\n> да", notify: true, kind: "user", authorName: "cli", awaitDelivery: true, toAgentId: "dir-19" } as never, fake.paseo as never);
    expect(fake.sent.slice(1).map(([id]) => id)).toEqual(["dir-14"]);
    expect(store.tasks.listComments(work.id).find((c) => c.id === again.comment.id)?.notifiedCount).toBe(1);
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.taskId === work.id && e.text.includes("отправившая сессия dir-19 закрыта"))).toBe(true);
    // An agent the daemon does not know is gone too.
    await domain.createComment({ taskId: work.id, body: "> ещё", notify: true, kind: "user", authorName: "cli", awaitDelivery: true, toAgentId: "nobody" } as never, fake.paseo as never);
    expect(fake.sent.slice(2).map(([id]) => id)).toEqual(["dir-14"]);
  });

  it("PLG-235: FVP-39 — the executor at work asked «подключи телефон», a director commented a minute before: «подключил» wakes the executor, not the director", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    fake.agents.set("dir-14", { id: "dir-14", status: "idle", provider: "claude", workspaceId: "hq", updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    await agentSays(executor.agentId, work.id, "Жду телефон: android-device take.");
    await agentSays("dir-14", work.id, "Директор: смотрю очередь.");
    await domain.createComment({ taskId: work.id, body: "**Владелец ответил в Telegram**\n\n> подключил", notify: true, kind: "user", authorName: "cli", awaitDelivery: true, toAgentId: executor.agentId } as never, fake.paseo as never);
    expect(fake.sent.map(([id]) => id)).toEqual([executor.agentId]);

    // The executor's run is closed: its answer follows the relay's rule (PLG-111) — held, not to the director.
    await agentSays(executor.agentId, work.id, "Готово.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await agentSays("dir-14", work.id, "Директор: ещё раз.");
    const before = fake.sent.length;
    await domain.createComment({ taskId: work.id, body: "> нет", notify: true, kind: "user", authorName: "cli", awaitDelivery: true, toAgentId: executor.agentId } as never, fake.paseo as never);
    expect(fake.sent.slice(before).filter(([id]) => id === "dir-14")).toEqual([]);
  });

  it("PLG-112: after «вернуть» the continuation goes quiet — the silence nudge reaches it, not the idle session of the round before nor the reviewer", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Готово.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.provider.startsWith("codex"))!;
    await agentSays(reviewer.agentId, work.id, "- нет теста на пустой ввод\nВердикт: вернуть");
    await turnEnds(reviewer.agentId);
    await relay!.reconcileNow();
    const handoff = fake.created.find((c) => c.agentId !== executor.agentId && c.agentId !== reviewer.agentId)!;
    await turnEnds(handoff.agentId, "Первой: нет");
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const again = fake.created.at(-1)!;
    expect(again.prompt).toContain("Продолжение: проверяющий вернул задачу на доработку.");
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    // The card keeps the old session idle beside the continuation.
    expect(store.tasks.listTaskThreads(work.id).map((t) => t.threadId)).toEqual(expect.arrayContaining([executor.agentId, again.agentId]));
    expect(fake.agents.get(executor.agentId)?.status).toBe("idle");

    // The continuation ends its turn without a status; ten quiet minutes later upstream's sweep runs.
    await turnEnds(again.agentId);
    const later = Date.now() + 11 * 60_000;
    await sweepStoppedTasks(store, fake.paseo as never, later);
    expect(fake.sent.filter(([, text]) => text === NUDGE_MESSAGE)).toEqual([[again.agentId, NUDGE_MESSAGE]]);
    expect(store.tasks.listComments(work.id).some((c) => c.kind === "system" && c.body.startsWith("No activity for 10 minutes: nudged the agent once."))).toBe(true);
    // Not Stopped in the same sweep: the nudged agent has its quiet spell to answer in.
    expect(store.tasks.getTaskStoppedSince(work.id)).toBeNull();
    // Still quiet: Stopped as upstream, by the agent at work; the old session is never nudged.
    await sweepStoppedTasks(store, fake.paseo as never, later + 60_000);
    expect(store.tasks.getTaskStoppedSince(work.id)).not.toBeNull();
    expect(fake.sent.filter(([id]) => id === executor.agentId || id === reviewer.agentId)).toEqual([]);
  });

  it("PLG-112: only sessions of closed runs on a quiet card — nobody is nudged and it goes to Stopped; an agent started by hand, a dry-run chain and a stopped relay as upstream", async () => {
    const { make } = board();
    await writeConfig({ concurrency: 0 });
    start();
    const idle = (id: string) => fake.agents.set(id, { id, status: "idle", provider: "claude", workspaceId: `ws-${id}`, updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    const card = (title: string, agentId: string, closedRun: boolean) => {
      const task = make(title);
      idle(agentId);
      store.tasks.upsertTaskThread({ taskId: task.id, threadId: agentId, presetName: "Dev", title, liveStatus: "idle" });
      if (closedRun) {
        const r = relay!.state.insertRun({ chainId: "factory", role: "executor", taskId: task.id, agentId, workspaceId: `ws-${agentId}` });
        relay!.state.closeRun(r.id, "waiting", { detail: "ждёт другую задачу" });
      }
      // In Progress by somebody else than a run of the relay (as DST-47 at 14:06).
      domain.updateTask({ taskId: task.id, status: "in_progress", authorName: "You" });
      return task;
    };
    const old = card("Old", "agent-old", true);
    const hand = card("Hand", "agent-hand", false);
    const later = Date.now() + 11 * 60_000;
    await sweepStoppedTasks(store, fake.paseo as never, later);
    const nudged = () => fake.sent.filter(([, text]) => text === NUDGE_MESSAGE).map(([id]) => id);
    expect(nudged()).toEqual(["agent-hand"]);
    expect(store.tasks.listComments(old.id).some((c) => c.kind === "system" && c.body === "No activity for 10 minutes, and no agent could be nudged.")).toBe(true);
    expect(store.tasks.getTaskStoppedSince(old.id)).not.toBeNull();
    expect(store.tasks.getTaskStoppedSince(hand.id)).toBeNull();
    const note = relay!.state.listEvents({ type: "note" }).find((e) => e.taskId === old.id)!;
    expect(note.text).toContain(`${old.key}: толчок Tasks при тишине не отправлен — на карточке только сессии закрытых запусков эстафеты: agent-old (исполнитель, закрыт в`);
    await sweepStoppedTasks(store, fake.paseo as never, later + 60_000);
    expect(nudged()).toEqual(["agent-hand"]);

    // A dry-run chain only writes what it would do: upstream nudges the old session.
    await writeConfig({ concurrency: 0, mode: "dry-run" });
    const dry = card("Dry", "agent-dry", true);
    await sweepStoppedTasks(store, fake.paseo as never, later);
    expect(nudged()).toEqual(["agent-hand", "agent-dry"]);
    // Stopped: the wrappers are gone.
    await writeConfig({ concurrency: 0 });
    const state = relay!.state;
    relay!.stop();
    relay = null;
    const gone = card("Gone", "agent-gone", false);
    const r = state.insertRun({ chainId: "factory", role: "executor", taskId: gone.id, agentId: "agent-gone" });
    state.closeRun(r.id, "waiting", { detail: "ждёт другую задачу" });
    await sweepStoppedTasks(store, fake.paseo as never, later);
    expect(nudged()).toEqual(["agent-hand", "agent-dry", "agent-gone"]);
    // The dry-run card nudged a sweep before, still quiet: Stopped, as upstream.
    expect(store.tasks.getTaskStoppedSince(dry.id)).not.toBeNull();
  });

  it("PLG-158: an epic In Progress and a task with ask-lead are quiet — the sweep nudges neither, a Stopped one stops being Stopped", async () => {
    const { make } = board();
    await writeConfig({ concurrency: 0 });
    start();
    const idle = (id: string) => fake.agents.set(id, { id, status: "idle", provider: "claude", workspaceId: `ws-${id}`, updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    const card = (title: string, agentId: string, label: string | null) => {
      const task = make(title);
      idle(agentId);
      store.tasks.upsertTaskThread({ taskId: task.id, threadId: agentId, presetName: "Dev", title, liveStatus: "idle" });
      const labelIds = label ? [store.tasks.createLabel({ projectId: task.projectId, name: label, color: "gray" }).id] : [];
      domain.updateTask({ taskId: task.id, status: "in_progress", labelIds, authorName: "You" });
      return task;
    };
    const epicCard = card("Epic", "agent-lead", "epic");
    const asking = card("Asks", "agent-exec", "ask-lead");
    const plain = card("Plain", "agent-plain", null);
    store.tasks.setTaskStoppedSince(asking.id, new Date().toISOString());
    const later = Date.now() + 11 * 60_000;
    await sweepStoppedTasks(store, fake.paseo as never, later);
    await sweepStoppedTasks(store, fake.paseo as never, later + 60_000);
    const nudged = fake.sent.filter(([, text]) => text === NUDGE_MESSAGE).map(([id]) => id);
    expect(nudged).toEqual(["agent-plain"]);
    expect(store.tasks.getTaskStoppedSince(epicCard.id)).toBeNull();
    expect(store.tasks.getTaskStoppedSince(asking.id)).toBeNull();
    expect(store.tasks.getTaskStoppedSince(plain.id)).not.toBeNull();
  });

  it("one workspace per card: a manual delegate reuses the task's live workspace, a new one only without it", async () => {
    const { make } = board();
    const work = make("Work");
    const dev = store.tasks.listPresets().find((p) => p.name === "Dev")!;
    const first = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    const second = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    expect(second.workspaceId).toBe(first.workspaceId);
    expect(fake.workspaces.size).toBe(1);
    // The workspace is gone (archived): the next delegate creates a new one.
    fake.workspaces.delete(first.workspaceId!);
    const third = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    expect(third.workspaceId).not.toBe(first.workspaceId);
  });

  it("the turn-end event has no final text: it is read from the agent timeline (seen live)", async () => {
    const { make } = board();
    const pick = make("Important");
    store.tasks.updateTask(pick.id, { status: "backlog" });
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const handoff = fake.created[0]!;
    domain.updateTask({ taskId: pick.id, status: "todo", authorName: `agent (${handoff.agentId})` });
    fake.timelines.set(handoff.agentId, "Из бэклога: PLG-2 — первая в плане\nПервой: PLG-2 — первая");
    await turnEnds(handoff.agentId, null);
    await relay!.reconcileNow();
    const closed = relay!.state.listRunsForTask(store.tasks.listTasks({ projectId: pick.projectId }).find((t) => t.title === "Home")!.id)[0]!;
    expect(closed).toMatchObject({ outcome: "choice", suggestion: "PLG-2" });
    expect(relay!.state.listEvents({ type: "backlog" })).toHaveLength(1);
  });

  it("dry-run: nothing starts, the journal says what would happen once a day", async () => {
    const { home, make } = board();
    make("Work");
    await writeConfig({ mode: "dry-run" });
    start();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(0);
    const lines = relayComments(home.id).filter((b) => b.includes("запустить исполнителя «Dev» на PLG-2"));
    expect(lines).toEqual(["[dry-run] было бы: запустить исполнителя «Dev» на PLG-2 (queue)"]);
    expect(notices).toHaveLength(0);
    // 64: the feed has it once, as a launch flagged dry-run.
    expect(relay!.state.listEvents({ type: "launch" })).toEqual([
      expect.objectContaining({ dryRun: true, taskKey: "PLG-2", text: "было бы: запустить исполнителя «Dev» на PLG-2 (queue)" }),
    ]);
  });

  it("26b: without review presets the check does not run: an error in the feed, no approve, no message", async () => {
    const { make } = board();
    const work = make("Ready", "in_review");
    await writeConfig({ executors: { PLG: { preset: "Dev", reviewPresets: [] } } });
    start();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(store.tasks.listLabelsForTask(work.id)).toHaveLength(0);
    expect(fake.created).toHaveLength(0);
    expect(notices).toHaveLength(0);
    expect(relay!.state.listEvents({ type: "error" }).some((e) => e.text.includes("нет заготовки проверяющего"))).toBe(true);
  });

  it("PLG-49: decisions and trouble go to the director's inbox route, not notifyCommand; «Директор: да» accepts", async () => {
    const { make } = board();
    const work = make("Ready", "in_review");
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    await writeConfig({}, { notify: { decision: inbox, digest: inbox } });
    start();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    await agentSays(reviewer.agentId, work.id, "Проверил.\nВердикт: приёмка владельца — видят пользователи");
    await turnEnds(reviewer.agentId);
    await relay!.reconcileNow();
    expect(notices).toEqual([["inbox", work.key, expect.stringContaining("приёмка: решает директор")]]);
    expect(notices.flat().join(" ")).not.toMatch(/вашей|Ответьте/);
    await domain.createComment({ taskId: work.id, body: "Директор: да, принимаю", notify: false, kind: "agent", authorName: "agent (dir)", threadId: "dir" });
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)!.status).toBe("done");
    expect(relay!.state.listEvents({ type: "notify" }).some((e) => e.text.startsWith("Решение — во входящие"))).toBe(true);
  });

  it("PLG-49: a «Вопрос:» wakes the product of its project; its «К директору:» goes to the director's inbox, not Telegram", async () => {
    const { project, make } = board();
    preset("Product", "claude");
    const q = make("Question", "on_hold");
    const label = store.tasks.createLabel({ projectId: project.id, name: "question", color: "gray" });
    domain.updateTask({ taskId: q.id, labelIds: [label.id], authorName: "agent (exec)" });
    await domain.createComment({ taskId: q.id, body: "Вопрос: экспорт в CSV или в XLSX?", notify: false, kind: "agent", authorName: "agent (exec)", threadId: "exec" });
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    await writeConfig({ product: { preset: "Product" } }, { notify: { decision: inbox, digest: inbox, urgent: ["telegram", "{taskKey}", "{message}"] }, skills: { executor: "relay-executor", reviewer: "relay-reviewer", handoff: "relay-handoff", lead: "ahq-product" } });
    start();
    await relay!.reconcileNow();
    const product = fake.created.find((c) => c.prompt.includes("Ты — продакт PLG"))!;
    expect(product.prompt).toContain("`ahq-product`");
    expect(product.prompt).toContain("экспорт в CSV или в XLSX?");
    expect(store.tasks.getTask(q.id)!.status).toBe("on_hold");
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.startsWith("Запущен продакт PLG «Product»") && e.taskKey === q.key)).toBe(true);
    expect(notices).toHaveLength(0);
    // Same facts again: one product per project.
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты — продакт"))).toHaveLength(1);

    await agentSays(product.agentId, q.id, "К директору: формат выгрузки задевает два направления, рекомендую CSV");
    await turnEnds(product.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(notices).toEqual([["inbox", q.key, expect.stringContaining("вопрос к директору от продакта: формат выгрузки задевает два направления")]]);
    expect(fake.archivedAgents).toContain(product.agentId);
    expect(fake.created.filter((c) => c.prompt.includes("Ты — продакт"))).toHaveLength(1);
  });

  it("PLG-57: «Срочно:» + urgent wakes the product at once; its «К директору: срочно» wakes the director in the office; nothing to Telegram", async () => {
    const { project, make } = board();
    preset("Product", "claude");
    preset("Director", "claude");
    const office = join(tempDir, "hq");
    await mkdir(office, { recursive: true });
    const down = make("Site down");
    const urgent = store.tasks.createLabel({ projectId: project.id, name: "urgent", color: "red" });
    domain.updateTask({ taskId: down.id, labelIds: [urgent.id], authorName: "agent (exec)" });
    await domain.createComment({ taskId: down.id, body: "Срочно: сайт отдаёт 502 с 10:05, откат не помог", notify: false, kind: "agent", authorName: "agent (exec)", threadId: "exec" });
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    // An old Telegram route for urgent in relay.json is ignored.
    await writeConfig(
      { product: { preset: "Product" }, director: { preset: "Director", directory: office } },
      { notify: { decision: inbox, digest: inbox, urgent: ["telegram", "{taskKey}", "{message}"] }, skills: { executor: "relay-executor", reviewer: "relay-reviewer", handoff: "relay-handoff", lead: "ahq-product" } },
    );
    start();
    await relay!.reconcileNow();
    const product = fake.created.find((c) => c.prompt.includes(`срочное снизу ${down.key}`))!;
    expect(product).toBeDefined();
    expect(product.prompt).toContain("`ahq-product`");
    expect(product.prompt).toContain("сайт отдаёт 502");
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.startsWith(`Срочное ${down.key}: запущен продакт PLG «Product»`))).toBe(true);
    // Same facts again: no second product.
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("срочное снизу"))).toHaveLength(1);

    await agentSays(product.agentId, down.id, "К директору: срочно — нужен откат DNS у регистратора, это деньги и публичное");
    await turnEnds(product.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.archivedAgents).toContain(product.agentId);
    const director = fake.created.find((c) => c.prompt.includes(`Ты — директор компании Auterva, срочное ${down.key}`))!;
    expect(director).toBeDefined();
    expect(director.prompt).toContain("нужен откат DNS у регистратора");
    expect(director.prompt).toContain(`paseo-telegram send --urgent ${down.key}`);
    expect(fake.workspaces.get(director.workspaceId)!.dir).toBe(office);
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.startsWith(`Срочное ${down.key}: запущен директор «Director»`))).toBe(true);
    // The director writes to the owner itself; the relay sent nothing anywhere.
    expect(notices).toHaveLength(0);
    await turnEnds(director.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.archivedAgents).not.toContain(director.agentId);
    expect(fake.created.filter((c) => c.prompt.includes("Ты — директор"))).toHaveLength(1);
    expect(notices).toHaveLength(0);
  });

  it("PLG-300: the verdict «приёмка владельца» wakes the director in the office at once; the feed says «Запущен директор … на приёмку KEY»; no second one", async () => {
    const { make } = board();
    preset("Director", "claude");
    const office = join(tempDir, "hq");
    await mkdir(office, { recursive: true });
    const work = make("Screens", "in_review");
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    await writeConfig({ director: { preset: "Director", directory: office } }, { notify: { decision: inbox, digest: inbox } });
    start();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    await agentSays(reviewer.agentId, work.id, "Экраны сверил.\nВердикт: приёмка владельца — экраны видят пользователи");
    await turnEnds(reviewer.agentId);
    // One pass: the verdict read, approve set, the notice, and the director started.
    await relay!.reconcileNow();
    expect(notices).toEqual([["inbox", work.key, expect.stringContaining("приёмка: решает директор")]]);
    const director = fake.created.find((c) => c.prompt.includes(`Приёмка ${work.key}: реши по навыку \`ahq-director\``))!;
    expect(director).toBeDefined();
    expect(director.prompt).toContain("Экраны сверил.");
    expect(fake.workspaces.get(director.workspaceId)!.dir).toBe(office);
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.startsWith(`Запущен директор «Director» (claude) на приёмку ${work.key}`))).toBe(true);
    expect(store.tasks.getTask(work.id)!.status).toBe("in_review");
    // The next passes: at work, then done — no second director on the same case; it is not archived.
    await relay!.reconcileNow();
    await turnEnds(director.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты — директор"))).toHaveLength(1);
    expect(fake.archivedAgents).not.toContain(director.agentId);
    expect(relay!.state.listEvents({ type: "run" }).some((e) => e.text.includes(`Директор закончил ход по приёмке ${work.key}`))).toBe(true);
  });

  it("PLG-85: an epic in Todo without a lead → the relay starts its lead (the product), plan → In Review + approve → «Директор: да» → the lead slices", async () => {
    const { project, make } = board();
    preset("Product", "claude");
    const epic = make("Stats dashboard");
    const epicLabel = store.tasks.createLabel({ projectId: project.id, name: "epic", color: "purple" });
    store.tasks.createLabel({ projectId: project.id, name: "approve", color: "gray" });
    domain.updateTask({ taskId: epic.id, labelIds: [epicLabel.id], authorName: "agent (pm)" });
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    await writeConfig({ product: { preset: "Product" } }, { notify: { decision: inbox, digest: inbox }, skills: { executor: "relay-executor", reviewer: "relay-reviewer", handoff: "relay-handoff", lead: "ahq-product" } });
    start();
    await relay!.reconcileNow();
    const lead = fake.created.find((c) => c.prompt.includes(`Ты — ведущий эпика ${epic.key}`))!;
    expect(lead).toBeDefined();
    expect(lead.prompt).toContain("`ahq-product`");
    expect(lead.prompt).toContain("Шаг: план");
    // No executor on an epic; the epic is In Progress — the plan phase.
    expect(fake.created.filter((c) => c.prompt.includes("Ты исполнитель"))).toHaveLength(0);
    expect(store.tasks.getTask(epic.id)!.status).toBe("in_progress");
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.startsWith(`Эпик ${epic.key}: запущен ведущий — продакт PLG «Product»`) && e.taskKey === epic.key)).toBe(true);
    // Same facts again: one lead.
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты — ведущий эпика"))).toHaveLength(1);

    // The lead writes the plan and puts the epic In Review: approve, one decision for the director.
    domain.updateTask({ taskId: epic.id, status: "in_review", authorName: `agent (${lead.agentId})` });
    await turnEnds(lead.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.archivedAgents).toContain(lead.agentId);
    expect(store.tasks.listLabelsForTask(epic.id).map((l) => l.name)).toContain("approve");
    expect(notices).toEqual([["inbox", epic.key, expect.stringContaining("план эпика ждёт одобрения")]]);
    expect(fake.created.filter((c) => c.prompt.includes("Ты — ведущий эпика"))).toHaveLength(1);

    // «Директор: да» → In Progress, and the next pass starts the lead on slicing, once.
    await domain.createComment({ taskId: epic.id, body: "Директор: да", notify: false, kind: "agent", authorName: "agent (dir)", threadId: "dir" });
    await relay!.reconcileNow();
    expect(store.tasks.getTask(epic.id)!.status).toBe("in_progress");
    await relay!.reconcileNow();
    const slicer = fake.created.filter((c) => c.prompt.includes(`Ты — ведущий эпика ${epic.key}`)).at(-1)!;
    expect(slicer.agentId).not.toBe(lead.agentId);
    expect(slicer.prompt).toContain("Шаг: нарезка");
    await turnEnds(slicer.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты — ведущий эпика"))).toHaveLength(2);
    expect(relay!.state.listEvents({ type: "run" }).filter((e) => e.text.startsWith(`Ведущий эпика ${epic.key} закончил ход`))).toHaveLength(2);
  });

  it("PLG-155: the feed gets its own lines for remarks to an epic plan and for the plan approved, beside the relay's comments", async () => {
    const { project, make } = board();
    preset("Product", "claude");
    const epic = make("Feed lines");
    const epicLabel = store.tasks.createLabel({ projectId: project.id, name: "epic", color: "purple" });
    store.tasks.createLabel({ projectId: project.id, name: "approve", color: "gray" });
    domain.updateTask({ taskId: epic.id, status: "in_review", description: "## План\n1. Шаг\nЗона владельца: нет", labelIds: [epicLabel.id], authorName: "agent (lead)" });
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    await writeConfig({ product: { preset: "Product" } }, { notify: { decision: inbox, digest: inbox }, skills: { executor: "relay-executor", reviewer: "relay-reviewer", handoff: "relay-handoff", lead: "ahq-product" } });
    start();
    await relay!.reconcileNow();
    const statusLines = () => relay!.state.listEvents({ type: "status" }).filter((e) => e.taskKey === epic.key).map((e) => e.text);
    const relayComments = (prefix: string) => store.tasks.listComments(epic.id).filter((c) => c.body.startsWith(prefix));

    // Remarks: the comment to the lead and a line in the feed, once each.
    await domain.createComment({ taskId: epic.id, body: "Директор: добавь шаг про архив", notify: false, kind: "agent", authorName: "agent (dir)", threadId: "dir" });
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(store.tasks.getTask(epic.id)!.status).toBe("in_progress");
    expect(relayComments("Эстафета: правки к плану")).toHaveLength(1);
    expect(statusLines().filter((t) => t.startsWith(`${epic.key}: правки к плану эпика (`) && t.endsWith("— ведущему."))).toHaveLength(1);

    // The plan again, «Директор: да»: the comment and the line «план эпика одобрен», once each.
    const lead = fake.created.find((c) => c.prompt.includes(`Ты — ведущий эпика ${epic.key}`))!;
    expect(lead).toBeDefined();
    domain.updateTask({ taskId: epic.id, status: "in_review", authorName: `agent (${lead.agentId})` });
    await turnEnds(lead.agentId);
    await relay!.reconcileNow();
    await domain.createComment({ taskId: epic.id, body: "Директор: да", notify: false, kind: "agent", authorName: "agent (dir)", threadId: "dir" });
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(store.tasks.getTask(epic.id)!.status).toBe("in_progress");
    expect(relayComments("Эстафета: план одобрен")).toHaveLength(1);
    expect(statusLines().filter((t) => t.startsWith(`${epic.key}: план эпика одобрен (`))).toHaveLength(1);
  });

  it("PLG-158: «Ведущему:» in a sub-task → «Вопрос из …» to the lead, its answer with --notify reaches the executor; a verdict goes to the same lead session", async () => {
    const { project, make } = board();
    preset("Product", "claude");
    const epic = make("Board alive");
    const epicLabel = store.tasks.createLabel({ projectId: project.id, name: "epic", color: "purple" });
    const askLead = store.tasks.createLabel({ projectId: project.id, name: "ask-lead", color: "gray" });
    domain.updateTask({ taskId: epic.id, status: "in_progress", description: "## План\n1. Sub\n2. Done one\nЗона владельца: нет", labelIds: [epicLabel.id], authorName: "agent (pm)" });
    const sub = domain.createTask({ projectId: project.id, title: "Sub", status: "todo", parentTaskId: epic.id });
    const doneOne = domain.createTask({ projectId: project.id, title: "Done one", status: "in_review", parentTaskId: epic.id });
    if (!sub.ok || !doneOne.ok) throw new Error("sub-task");
    await writeConfig({ product: { preset: "Product" }, concurrency: 1, todoMin: 0, reportGraceMinutes: 0, askLeadHoldMinutes: 30 }, { skills: { executor: "relay-executor", reviewer: "relay-reviewer", handoff: "relay-handoff", lead: "ahq-product" } });
    start();
    // The relay's lead sliced the epic an hour ago.
    const sliced = relay!.state.insertRun({ chainId: "factory", role: "product", taskId: epic.id, agentId: "lead-old", reason: leadRunReason("PLG", epic.id, "slice"), startedAt: new Date(Date.now() - 3600_000).toISOString() });
    relay!.state.closeRun(sliced.id, "reported", { endedAt: new Date(Date.now() - 3500_000).toISOString() });
    domain.updateTask({ taskId: doneOne.task.id, status: "todo", authorName: "You" });
    domain.updateTask({ taskId: doneOne.task.id, status: "backlog", authorName: "You" });
    await relay!.reconcileNow();
    const exec = fake.created.find((c) => c.prompt.includes(`Задача ${sub.task.key},`))!;
    expect(exec).toBeDefined();

    // The executor asks its lead and ends its turn In Progress.
    await agentSays(exec.agentId, sub.task.id, "Ведущему: делать проверку сейчас или после архива?");
    domain.updateTask({ taskId: sub.task.id, labelIds: [askLead.id], authorName: `agent (${exec.agentId})` });
    await turnEnds(exec.agentId);
    await relay!.reconcileNow();
    const lead = fake.created.find((c) => c.prompt.includes(`Ты — ведущий эпика ${epic.key}`))!;
    expect(lead).toBeDefined();
    expect(lead.prompt).toContain(`Вопрос из ${sub.task.key}`);
    expect(lead.prompt).toContain(`paseo-tasks comment ${sub.task.key} --notify`);
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.taskKey === epic.key && e.text.includes(`Вопрос из ${sub.task.key}`))).toBe(true);
    // No «отчитайся» while it waits.
    expect(fake.sent.filter(([id]) => id === exec.agentId)).toHaveLength(0);

    // The lead answers in the sub-task with --notify: upstream hands it to the executor.
    await domain.createComment({ taskId: sub.task.id, body: "Ведущий: после архива.", notify: true, kind: "agent", authorName: `agent (${lead.agentId})`, threadId: lead.agentId, awaitDelivery: true }, fake.paseo as never);
    expect(fake.sent.filter(([id, text]) => id === exec.agentId && text.includes("Ведущий: после архива."))).toHaveLength(1);
    await turnEnds(lead.agentId);
    await relay!.reconcileNow();
    expect(store.tasks.listLabelsForTask(sub.task.id).map((l) => l.name)).not.toContain("ask-lead");
    // The lead's session stays for the next event.
    expect(fake.archivedAgents).not.toContain(lead.agentId);
    expect(relay!.state.listOpenRuns("factory").some((r) => r.agentId === lead.agentId)).toBe(false);

    // A verdict on a sub-task: the same session gets it — no new agent.
    const review = relay!.state.insertRun({ chainId: "factory", role: "reviewer", taskId: doneOne.task.id, agentId: "rev-1" });
    relay!.state.closeRun(review.id, "accepted", { reportCommentId: "c-verdict" });
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты — ведущий эпика"))).toHaveLength(1);
    const toLead = fake.sent.filter(([id]) => id === lead.agentId).map(([, text]) => text);
    expect(toLead).toEqual([expect.stringContaining(`Вердикт проверяющего по ${doneOne.task.key}: принято (Done), комментарий c-verdict`)]);
    expect(relay!.state.listEvents({ type: "launch" }).some((e) => e.text.startsWith(`Эпик ${epic.key}: ведущему (та же сессия ${lead.agentId}, ход 2)`) && e.text.includes(`вердикт ${doneOne.task.key} (принято)`))).toBe(true);
  });

  it("PLG-154: an epic moved In Progress by hand (approve off) on the owner's recorded «да» → after 30 min the relay hands over and the lead slices; without an approval → one decision", async () => {
    const { project, make } = board();
    preset("Product", "claude");
    const epicLabel = store.tasks.createLabel({ projectId: project.id, name: "epic", color: "purple" });
    const approveLabel = store.tasks.createLabel({ projectId: project.id, name: "approve", color: "gray" });
    const zone = "## План\n1. API\n2. Выкладка (зона владельца: публичное)\n## Журнал решений";
    const planned = (title: string) => {
      const epic = make(title);
      domain.updateTask({ taskId: epic.id, description: zone, status: "in_review", labelIds: [epicLabel.id, approveLabel.id], authorName: "agent (lead)" });
      return epic;
    };
    const approved = planned("Board alive");
    const unapproved = planned("Stats dashboard");
    // An old sub-task in Backlog is not open work (PLG-19 had PLG-4 there).
    const old = domain.createTask({ projectId: project.id, title: "Old", status: "backlog", parentTaskId: approved.id });
    if (!old.ok) throw new Error("sub-task");
    await domain.createComment({ taskId: approved.id, body: "Владелец 28.12: «да» на план.", notify: false, kind: "agent", authorName: "agent (dir)", threadId: "dir" });
    domain.updateTask({ taskId: approved.id, status: "in_progress", labelIds: [epicLabel.id], authorName: "agent (dir)" });
    // Moved with approve left on: taking it off would be an approval by itself (PLG-153).
    domain.updateTask({ taskId: unapproved.id, status: "in_progress", authorName: "agent (dir)" });
    // The plan's notice of 27.12 was sent and never answered in words (the director moved the epic instead):
    // it does not hold the notice about the standing epic.
    initOutbox(store.db);
    putNotice(store.db, { key: "notify:epic-plan-owner:c-old", chainId: "factory", taskKey: unapproved.key, channel: "decision", text: "нужен «да» владельца" }, Date.now() - 3600_000);
    store.db.prepare("UPDATE relay_outbox SET status = 'sent', sent_at = ? WHERE key = ?").run(new Date(Date.now() - 3600_000).toISOString(), "notify:epic-plan-owner:c-old");
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    await writeConfig({ product: { preset: "Product" } }, { notify: { decision: inbox, digest: inbox }, skills: { executor: "relay-executor", reviewer: "relay-reviewer", handoff: "relay-handoff", lead: "ahq-product" } });
    let shift = 0;
    start({ now: () => Date.now() + shift });
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты — ведущий эпика"))).toHaveLength(0);
    expect(notices).toHaveLength(0);

    shift = 31 * 60_000;
    await relay!.reconcileNow();
    const slicer = fake.created.find((c) => c.prompt.includes(`Ты — ведущий эпика ${approved.key}`))!;
    expect(slicer).toBeDefined();
    expect(slicer.prompt).toContain("Шаг: нарезка");
    expect(store.tasks.listComments(approved.id).some((c) => c.authorName === "Эстафета" && c.body.startsWith("Эстафета: план одобрен (владелец)"))).toBe(true);
    expect(relay!.state.listEvents({ type: "status" }).some((e) => e.taskKey === approved.key && e.text.includes("ведущий на нарезку"))).toBe(true);
    expect(fake.created.filter((c) => c.prompt.includes(`Ты — ведущий эпика ${unapproved.key}`))).toHaveLength(0);
    expect(notices).toEqual([["inbox", unapproved.key, expect.stringContaining("эпик в работе без одобренного плана и без подзадач")]]);
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.taskKey === unapproved.key && e.text.includes("одобренного плана не видно"))).toBe(true);

    // The slicing lead ends its turn with a sub-task in Todo: nothing more; the unapproved epic is told once.
    domain.createTask({ projectId: project.id, title: "API", status: "todo", parentTaskId: approved.id });
    await turnEnds(slicer.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты — ведущий эпика"))).toHaveLength(1);
    // (The idle handoff of this board has its own notice; only the epics' count here.)
    expect(notices.filter((n) => n[1] === approved.key || n[1] === unapproved.key)).toHaveLength(1);
  });

  it("PLG-153: a sub-task with «Зона владельца: п. N — …» waits for the owner's «да», the other sub-task runs; one notice to the director; his «да» in it → an executor", async () => {
    const { project, make } = board();
    preset("Product", "claude");
    const epic = make("Board alive");
    const epicLabel = store.tasks.createLabel({ projectId: project.id, name: "epic", color: "purple" });
    domain.updateTask({ taskId: epic.id, status: "in_progress", description: "## План\n1. Лимит\n5. Разовая чистка (зона владельца)\nЗона владельца: да — п. 5, чистка по списку dry-run", labelIds: [epicLabel.id], authorName: "agent (pm)" });
    const held = domain.createTask({ projectId: project.id, title: "Чистка", status: "todo", parentTaskId: epic.id, description: "Зачем: разовая чистка.\nЗона владельца: п. 5 — разовая чистка рабочих копий по списку dry-run\n## Готово, когда\n- удалено по списку" });
    const free = domain.createTask({ projectId: project.id, title: "Лимит", status: "todo", parentTaskId: epic.id, description: "## Готово, когда\n- лимит" });
    if (!held.ok || !free.ok) throw new Error("sub-task");
    const inbox = { command: ["inbox", "{taskKey}", "{message}"], batch: false };
    await writeConfig({ product: { preset: "Product" }, concurrency: 2, todoMin: 0 }, { notify: { decision: inbox, digest: inbox }, skills: { executor: "relay-executor", reviewer: "relay-reviewer", handoff: "relay-handoff", lead: "ahq-product" } });
    start();
    // The relay's lead sliced the epic an hour ago.
    const sliced = relay!.state.insertRun({ chainId: "factory", role: "product", taskId: epic.id, agentId: "lead-old", reason: leadRunReason("PLG", epic.id, "slice"), startedAt: new Date(Date.now() - 3600_000).toISOString() });
    relay!.state.closeRun(sliced.id, "reported", { endedAt: new Date(Date.now() - 3500_000).toISOString() });
    await relay!.reconcileNow();
    const execs = () => fake.created.filter((c) => c.prompt.includes(`Задача ${held.task.key},`));
    expect(fake.created.some((c) => c.prompt.includes(`Задача ${free.task.key},`))).toBe(true);
    expect(execs()).toHaveLength(0);
    expect(notices.filter((n) => n[1] === held.task.key)).toEqual([["inbox", held.task.key, expect.stringContaining(`зона владельца: п. 5 — разовая чистка рабочих копий по списку dry-run (подзадача эпика ${epic.key})`)]]);
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.taskKey === held.task.key && e.text.includes("исполнителю не выдаётся до «да» владельца"))).toBe(true);
    // Next pass: still held, no second notice.
    await relay!.reconcileNow();
    expect(execs()).toHaveLength(0);
    expect(notices.filter((n) => n[1] === held.task.key)).toHaveLength(1);
    // Not even queued: the shared-folder wait never named it.
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.taskKey === held.task.key && e.text.includes("ждёт, пока закончит"))).toBe(false);

    // The owner answers in the sub-task (the app; the bot's button lands the same way).
    await domain.createComment({ taskId: held.task.id, body: "да", notify: false, kind: "user", authorName: "You" });
    await relay!.reconcileNow();
    // Let go; the project's shared folder is busy with the other executor until its turn ends.
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.taskKey === held.task.key && e.text.includes("ждёт, пока закончит другой исполнитель"))).toBe(true);
    const freeExec = fake.created.find((c) => c.prompt.includes(`Задача ${free.task.key},`))!;
    await agentSays(freeExec.agentId, free.task.id, "Готово к проверке.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: free.task.id, status: "in_review", authorName: `agent (${freeExec.agentId})` });
    await turnEnds(freeExec.agentId);
    await relay!.reconcileNow();
    expect(execs()).toHaveLength(1);
    expect(relay!.state.listEvents({ type: "status" }).some((e) => e.taskKey === held.task.key && e.text.includes("«да» владельца по зоне владельца"))).toBe(true);
  });

  it("PLG-49 check 1: a task created straight in On Hold with question → answer, question taken off separately → Todo after reconcile", async () => {
    const { project } = board();
    const question = store.tasks.createLabel({ projectId: project.id, name: "question", color: "gray" });
    const other = store.tasks.createLabel({ projectId: project.id, name: "later", color: "gray" });
    const create = (title: string, labelIds: string[], description = "") => {
      const created = domain.createTask({ projectId: project.id, title, status: "on_hold", labelIds, description });
      if (!created.ok) throw new Error("task");
      return created.task;
    };
    // Asked in a comment / in the description, answered, the label cleared in a separate update; no status change by hand.
    const asked = create("Asked", [question.id]);
    await domain.createComment({ taskId: asked.id, body: "Вопрос: экспорт в CSV или XLSX?", notify: false, kind: "agent", authorName: "agent (exec)", threadId: "exec" });
    const inDescription = create("In description", [question.id], "Контекст.\nВопрос: какой домен?");
    // Created On Hold without a question: a deliberate hold, a later label change does not resume it.
    const deliberate = create("Waiting for people", [other.id]);
    await writeConfig();
    for (const t of [asked, inDescription]) {
      await domain.createComment({ taskId: t.id, body: "CSV, XLSX потом.", notify: false, kind: "agent", authorName: "agent (product)", threadId: "product" });
      domain.updateTask({ taskId: t.id, labelIds: [], authorName: "agent (product)" });
    }
    domain.updateTask({ taskId: deliberate.id, labelIds: [], authorName: "agent (x)" });
    start();
    await relay!.reconcileNow();
    expect(store.tasks.getTask(asked.id)!.status).toBe("todo");
    expect(store.tasks.getTask(inDescription.id)!.status).toBe("todo");
    expect(store.tasks.getTask(deliberate.id)!.status).toBe("on_hold");
    expect(relay!.state.listEvents({ type: "status" }).filter((e) => e.text.includes("question снята (agent (product))")).map((e) => e.taskKey).sort()).toEqual([asked.key, inDescription.key].sort());
  });

  it("listens to events and stops cleanly", () => {
    board();
    start();
    expect(server.count("agent.turn_ended")).toBe(1);
    relay!.stop();
    expect(server.count("agent.turn_ended")).toBe(0);
    relay = null;
  });

  it("73: pause from the CLI and the board button: nothing starts, running agents finish, resume starts again", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    const paused = await runTasksCli(["relay", "pause"], store, domain, { threadId: "lead-1" });
    expect(paused.exitCode).toBe(0);
    expect(paused.stdout).toContain("Эстафета: пауза");
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(0);
    const status = server.call("tasks.relay_status") as { state: string; paused: boolean; queued: number; pausedBy: string; source: string };
    expect(status).toMatchObject({ state: "paused", paused: true, queued: 1, pausedBy: "агент lead-1", source: "button" });
    const events = relay!.state.listEvents({ type: "pause" });
    expect(events.map((e) => e.text)).toEqual([expect.stringContaining("Пауза (агент lead-1)")]);

    const resumed = server.call("tasks.relay_set_paused", { paused: false }) as { paused: boolean };
    expect(resumed.paused).toBe(false);
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    expect(store.tasks.getTask(work.id)!.status).toBe("in_progress");
    expect((server.call("tasks.relay_status") as { state: string; working: number })).toMatchObject({ state: "running", working: 1 });
    // A pause now leaves the executor at work; the status says so.
    server.call("tasks.relay_set_paused", { paused: true });
    await relay!.reconcileNow();
    expect(fake.archivedAgents).toHaveLength(0);
    const json = JSON.parse((await runTasksCli(["relay", "status", "--json"], store, domain, {})).stdout);
    expect(json).toMatchObject({ state: "paused", working: 1, detail: "работающие доделывают ход" });
  });

  it("78: version 2 takes every project on the board; one without a Paseo link gets one owner task", async () => {
    const { make } = board();
    make("Work");
    const inbox = domain.createProject({ name: "Unsorted", prefix: "UNS", color: "gray", linkedBbProjectId: null }).project;
    const stray = domain.createTask({ projectId: inbox.id, title: "Stray", status: "todo" });
    expect(stray.ok).toBe(true);
    await writeFile(join(tempDir, "relay.json"), JSON.stringify({
      version: 2, id: "factory", mode: "live", homeTask: "PLG-1",
      presets: { executor: "Dev", reviewers: ["Review Codex"], handoff: "Handoff" },
    }));
    start();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]!.prompt).toContain("PLG-2");
    const asks = store.tasks.listTasks({ projectId: inbox.id }).filter((t) => t.title.includes("Привязать"));
    expect(asks).toHaveLength(1);
    expect(store.tasks.listLabels(inbox.id).map((l) => l.name)).toContain("owner");
    await relay!.reconcileNow();
    expect(store.tasks.listTasks({ projectId: inbox.id }).filter((t) => t.title.includes("Привязать"))).toHaveLength(1);
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.text.startsWith("UNS: проект не привязан"))).toBe(true);
  });

  it("80: the reviewer works in its own copy of the executor's HEAD, nested repositories too; the copy goes after the verdict", async () => {
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const commitIn = async (dir: string, file: string, text: string) => {
      await mkdir(dir, { recursive: true });
      if (!existsSync(join(dir, ".git"))) sh(dir, "init", "-q");
      await writeFile(join(dir, file), text);
      sh(dir, "add", file);
      sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
      return sh(dir, "rev-parse", "HEAD");
    };
    await writeFile(join(tempDir, ".gitignore"), "plugins/\nreview-copies/\n*.db*\nrelay.json\n");
    const head = await commitIn(tempDir, "README.md", "outer v1");
    await commitIn(join(tempDir, "plugins", "inner"), "code.ts", "inner v1");
    await mkdir(join(tempDir, "node_modules"), { recursive: true });

    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    expect(reviewer.workspaceId).not.toBe(executor.workspaceId);
    const copyDir = fake.workspaces.get(reviewer.workspaceId)!.dir;
    expect(copyDir.startsWith(join(tempDir, "review-copies"))).toBe(true);
    expect(sh(copyDir, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(copyDir, "plugins", "inner", "code.ts"), "utf8")).toBe("inner v1");
    expect(existsSync(join(copyDir, "node_modules"))).toBe(true);
    expect(reviewer.prompt).toContain(`Ты работаешь в своей временной копии ${copyDir}`);

    // What the reviewer writes stays in its copy.
    await writeFile(join(copyDir, "plugins", "inner", "code.ts"), "reviewer was here");
    expect(readFileSync(join(tempDir, "plugins", "inner", "code.ts"), "utf8")).toBe("inner v1");

    await agentSays(reviewer.agentId, work.id, "Проверил.\nВердикт: принято");
    await turnEnds(reviewer.agentId);
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("done");
    expect(existsSync(copyDir)).toBe(false);
    expect(fake.archivedWorkspaces).toContain(reviewer.workspaceId);
    expect(sh(join(tempDir, "plugins", "inner"), "worktree", "list")).not.toContain("review-copies");
    expect(sh(tempDir, "worktree", "list")).not.toContain("review-copies");
  });

  // PLG-28: the guard watches the reviewer's copy, the copy is cut at the commits of the executor's report.
  describe("PLG-28: review copy from the executor's report", () => {
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const commitIn = async (dir: string, file: string, text: string) => {
      await mkdir(dir, { recursive: true });
      if (!existsSync(join(dir, ".git"))) sh(dir, "init", "-q", "-b", "main");
      await writeFile(join(dir, file), text);
      sh(dir, "add", file);
      sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
      return sh(dir, "rev-parse", "HEAD");
    };
    // A commit whose first 7 characters are digits only, as about 1 in 27 commits are (PLG-395): the same change
    // committed again with another message until its hash reads as a number.
    const digitCommitIn = async (dir: string, file: string, text: string) => {
      const first = await commitIn(dir, file, text);
      const parent = sh(dir, "rev-parse", "HEAD^");
      const tree = sh(dir, "rev-parse", "HEAD^{tree}");
      for (let n = 0; n < 5000; n++) {
        const sha = /^\d{7}/.test(first) && n === 0 ? first : sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-p", parent, "-m", `${file} ${n}`);
        if (/^\d{7}/.test(sha)) {
          sh(dir, "update-ref", "HEAD", sha);
          return sha;
        }
      }
      throw new Error("no commit of digits");
    };
    // The executor reports and goes to In Review; the reviewer starts. Returns the reviewer and its copy.
    const toReview = async (report: string) => {
      const { make } = board();
      const work = make("Work");
      await writeConfig();
      start();
      await relay!.reconcileNow();
      const executor = fake.created[0]!;
      await agentSays(executor.agentId, work.id, report);
      domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
      await turnEnds(executor.agentId);
      await relay!.reconcileNow();
      await relay!.reconcileNow();
      const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
      return { work, executor, reviewer, copyDir: fake.workspaces.get(reviewer.workspaceId)!.dir };
    };
    const verdict = async (reviewer: { agentId: string }, taskId: string) => {
      await agentSays(reviewer.agentId, taskId, "Проверил.\nВердикт: принято");
      await turnEnds(reviewer.agentId);
      await relay!.reconcileNow();
    };
    let outerDir: string;
    beforeEach(async () => {
      outerDir = await mkdtemp(join(tmpdir(), "tasks-relay-ext-"));
      await writeFile(join(tempDir, ".gitignore"), "plugins/\nreview-copies/\n*.db*\nrelay.json\n");
      await commitIn(tempDir, "README.md", "outer v1");
    });
    afterEach(async () => {
      await rm(outerDir, { recursive: true, force: true });
    });

    it("another agent's commit in the shared project folder during the review does not void the verdict", async () => {
      const { work, reviewer, copyDir } = await toReview("Сделано.\nПредлагаю следующим: нет");
      // Another agent commits to the shared folder (main) while the reviewer works.
      await commitIn(tempDir, "OTHER.md", "another task");
      await verdict(reviewer, work.id);
      expect(store.tasks.getTask(work.id)?.status).toBe("done");
      expect(relay!.state.listEvents({ type: "error" })).toEqual([]);
      expect(existsSync(copyDir)).toBe(false);
    });

    it("checking out another commit in the copy is fine; the reviewer's own commit there voids the verdict", async () => {
      await commitIn(tempDir, "README.md", "outer v2");
      const { work, reviewer, copyDir } = await toReview("Сделано.\nПредлагаю следующим: нет");
      // A bug check on the commit before the fix and back: allowed.
      sh(copyDir, "checkout", "-q", "--detach", "HEAD~1");
      await verdict(reviewer, work.id);
      expect(store.tasks.getTask(work.id)?.status).toBe("done");

      domain.updateTask({ taskId: work.id, status: "in_review" });
      await relay!.reconcileNow();
      await relay!.reconcileNow();
      const second = fake.created.filter((c) => c.prompt.includes("Ты проверяющий")).at(-1)!;
      expect(second.agentId).not.toBe(reviewer.agentId);
      const secondCopy = fake.workspaces.get(second.workspaceId)!.dir;
      await commitIn(secondCopy, "REVIEWER.md", "reviewer was here");
      await verdict(second, work.id);
      expect(store.tasks.getTask(work.id)?.status).not.toBe("done");
      expect(relay!.state.listEvents({ type: "error" }).map((e) => e.text).join("\n")).toContain("проверяющий коммитил в своей копии");
    });

    it("work in a nested repository on its branch: the copy holds the commit of the report, not the nested HEAD", async () => {
      const inner = join(tempDir, "plugins", "inner");
      const installed = await commitIn(inner, "code.ts", "inner v1");
      sh(inner, "checkout", "-q", "-b", "fix/thing");
      await commitIn(inner, "code.ts", "inner v2");
      const fixed = await commitIn(inner, "code.ts", "inner v3 — the fix");
      sh(inner, "checkout", "-q", "--detach", installed); // the shared folder runs the installed version
      const { reviewer, copyDir } = await toReview(`Сделано: ветка fix/thing, коммиты ${fixed.slice(0, 7)}.\nПредлагаю следующим: нет`);
      expect(readFileSync(join(copyDir, "plugins", "inner", "code.ts"), "utf8")).toBe("inner v3 — the fix");
      expect(sh(join(copyDir, "plugins", "inner"), "rev-parse", "HEAD")).toBe(fixed);
      expect(reviewer.prompt).toContain(`коммит ${fixed.slice(0, 12)} из отчёта исполнителя (ветка fix/thing)`);
      expect(sh(inner, "rev-parse", "HEAD")).toBe(installed);
    });

    it("work in a separate repository named in the report: the reviewer starts in its copy at the report's commit, submodules included", async () => {
      const lib = join(outerDir, "lib");
      await commitIn(lib, "lib.ts", "lib v1");
      const app = join(outerDir, "app");
      await commitIn(app, "app.ts", "app v1");
      execFileSync("git", ["-C", app, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib"]);
      sh(app, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "submodule");
      const done = await commitIn(app, "app.ts", "app v2 — the work");
      await commitIn(app, "app.ts", "app v3 — later, not in the report");
      const { reviewer, copyDir } = await toReview(`Работа в отдельном репозитории ${app}, коммит ${done.slice(0, 9)}.\nПредлагаю следующим: нет`);
      expect(copyDir.startsWith(join(tempDir, "review-copies"))).toBe(true);
      expect(readFileSync(join(copyDir, "app.ts"), "utf8")).toBe("app v2 — the work");
      expect(readFileSync(join(copyDir, "lib", "lib.ts"), "utf8")).toBe("lib v1");
      expect(reviewer.prompt).toContain(`отдельный репозиторий ${app} → ${copyDir}: коммит ${done.slice(0, 12)} из отчёта исполнителя`);
      await verdict(reviewer, (store.tasks.listTasks({}).find((t) => t.title === "Work"))!.id);
      expect(existsSync(copyDir)).toBe(false);
      expect(sh(app, "worktree", "list")).not.toContain("review-copies");
    });

    it("a branch without commits counts only when it is in one repository", async () => {
      const inner = join(tempDir, "plugins", "inner");
      const installed = await commitIn(inner, "code.ts", "inner v1");
      sh(inner, "checkout", "-q", "-b", "fix/only-here");
      const tip = await commitIn(inner, "code.ts", "inner v2");
      sh(inner, "checkout", "-q", "--detach", installed);
      const { findReviewTargets } = await import("../server/fork/review-copy");
      const one = [...(await findReviewTargets(tempDir, "Сделано, ветка fix/only-here.")).values()];
      expect(one.map((t) => [t.repo, t.commit, t.branch])).toEqual([[inner, tip, "fix/only-here"]]);
      // «main» is in both repositories: no target, every repository at its HEAD.
      expect((await findReviewTargets(tempDir, "Сделано, ветка main.")).size).toBe(0);
    });

    it("a separate repository merely mentioned next to work in the workspace gets no copy", async () => {
      const inner = join(tempDir, "plugins", "inner");
      const fixed = await commitIn(inner, "code.ts", "inner v1");
      const app = join(outerDir, "app");
      const quoted = await commitIn(app, "app.ts", "app v1");
      const { findReviewTargets } = await import("../server/fork/review-copy");
      const report = `Сделано: коммит ${fixed.slice(0, 7)}. Проверил на отчёте другой задачи: ${app} @ ${quoted.slice(0, 8)}.`;
      expect([...(await findReviewTargets(tempDir, report)).values()].map((t) => t.repo)).toEqual([inner]);
      // Only the separate repository knows a commit: it is copied.
      expect([...(await findReviewTargets(tempDir, `Работа в ${app}, коммит ${quoted.slice(0, 8)}.`)).values()].map((t) => t.repo)).toEqual([app]);
    });

    it("PLG-395: a short hash of digits only finds its commit; the separate repository merely mentioned gets no copy", async () => {
      const inner = join(tempDir, "plugins", "inner");
      await commitIn(inner, "code.ts", "inner v1");
      const fixed = await digitCommitIn(inner, "code.ts", "inner v2");
      const app = join(outerDir, "app");
      const quoted = await commitIn(app, "app.ts", "app v1");
      const { findReviewTargets } = await import("../server/fork/review-copy");
      const report = `Сделано: коммит ${fixed.slice(0, 7)}. Проверил на отчёте другой задачи: ${app} @ ${quoted.slice(0, 8)}.`;
      expect([...(await findReviewTargets(tempDir, report)).values()].map((t) => [t.repo, t.commit])).toEqual([[inner, fixed]]);
      // 8 characters too.
      expect([...(await findReviewTargets(tempDir, `Сделано: коммит ${fixed.slice(0, 8)}.`)).values()].map((t) => t.commit)).toEqual([fixed]);
    });

    it("PLG-395: dates, numbers and task keys of a report are no commit when no repository knows them, nor push out real hashes", async () => {
      const inner = join(tempDir, "plugins", "inner");
      const fixed = await commitIn(inner, "code.ts", "inner v1");
      const { findReviewTargets } = await import("../server/fork/review-copy");
      const numbers = "Проверено 20270102 и 20261231, прогонов 1234567, 7654321, 9999999, задачи PLG-395 и DST-1234567, время 1767225600.";
      expect((await findReviewTargets(tempDir, `Сделано. ${numbers}\nПредлагаю следующим: нет`)).size).toBe(0);
      // Fifty numbers before the real hash: it is still found.
      const many = Array.from({ length: 50 }, (_, i) => String(1000000 + i * 7919)).join(", ");
      // The hash with a letter a–f, as a word of digits after fifty numbers would be past the limit.
      const word = fixed.slice(0, Math.max(7, fixed.search(/[a-f]/) + 1));
      const found = await findReviewTargets(tempDir, `Числа: ${many}. ${numbers} Сделано: коммит ${word}.`);
      expect([...found.values()].map((t) => [t.repo, t.commit])).toEqual([[inner, fixed]]);
    });

    it("a report without commits: the reviewer is told to cut the copy himself and where from", async () => {
      const { reviewer } = await toReview("Сделано, всё работает.\nПредлагаю следующим: нет");
      expect(reviewer.prompt).toContain("код не нашёл ни одного коммита");
      expect(reviewer.prompt).toContain("worktree add --detach");
    });
  });

  // PLG-68 (DST-38): the executor removed its worktree after merging, before the reviewer started.
  describe("PLG-68: the executor's worktree is gone when the reviewer starts", () => {
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const commitIn = async (dir: string, file: string, text: string) => {
      await mkdir(dir, { recursive: true });
      if (!existsSync(join(dir, ".git"))) sh(dir, "init", "-q", "-b", "main");
      await writeFile(join(dir, file), text);
      sh(dir, "add", file);
      sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
      return sh(dir, "rev-parse", "HEAD");
    };
    // The executor (claude) works in its own worktree on a branch, reports, merges and removes the worktree.
    const executorInWorktree = async (opts: { report: (commit: string) => string; deleteBranch: boolean; merge: boolean }) => {
      preset("Review Claude", "claude");
      const { make } = board();
      const work = make("Work");
      await writeConfig({ executors: { PLG: { preset: "Dev", reviewPresets: ["Review Claude", "Review Codex"] } } });
      start();
      await relay!.reconcileNow();
      const executor = fake.created[0]!;
      const wt = join(tempDir, "worktrees", "plg-2-work");
      sh(tempDir, "worktree", "add", "-q", "-b", "plg-2-work", wt);
      // The relay's workspaces always carry the task title; the branch is the worktree folder's name.
      fake.workspaces.set(executor.workspaceId, { kind: "worktree", dir: wt, title: "PLG-2 · Work" });
      const commit = await commitIn(wt, "WORK.md", "the work");
      await agentSays(executor.agentId, work.id, opts.report(commit));
      domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
      if (opts.merge) sh(tempDir, "merge", "-q", "--ff-only", "plg-2-work");
      sh(tempDir, "worktree", "remove", wt);
      if (opts.deleteBranch) sh(tempDir, "branch", "-q", "-d", "plg-2-work");
      await turnEnds(executor.agentId);
      return { work, executor, wt, commit };
    };
    const reviewers = () => fake.created.filter((c) => c.prompt.includes("Ты проверяющий"));
    beforeEach(async () => {
      await writeFile(join(tempDir, ".gitignore"), "plugins/\nreview-copies/\nworktrees/\n*.db*\nrelay.json\n");
      await commitIn(tempDir, "README.md", "v1");
    });

    it("merged and branch deleted (DST-38): the reviewer the relay chose starts in its copy at the report's commit, no error", async () => {
      const { executor, wt, commit } = await executorInWorktree({ report: (c) => `Сделано: коммит ${c.slice(0, 7)} слит в main.\nПредлагаю следующим: нет`, deleteBranch: true, merge: true });
      await relay!.reconcileNow();
      await relay!.reconcileNow();
      const [reviewer, ...more] = reviewers();
      expect(more).toHaveLength(0);
      // Claude did the work: the relay picks Codex, and Codex it stays.
      expect(reviewer!.provider.startsWith("codex/")).toBe(true);
      expect(reviewer!.workspaceId).not.toBe(executor.workspaceId);
      const copyDir = fake.workspaces.get(reviewer!.workspaceId)!.dir;
      expect(copyDir.startsWith(join(tempDir, "review-copies"))).toBe(true);
      expect(sh(copyDir, "rev-parse", "HEAD")).toBe(commit);
      expect(readFileSync(join(copyDir, "WORK.md"), "utf8")).toBe("the work");
      expect(reviewer!.prompt).toContain(`Рабочего места исполнителя ${wt} больше нет`);
      expect(reviewer!.prompt).not.toContain(`Рабочее место исполнителя: ${wt}`);
      expect(relay!.state.listEvents({ type: "error" })).toEqual([]);
      expect(relay!.state.listEvents({ type: "note" }).map((e) => e.text).join("\n")).toContain(`рабочей копии исполнителя ${wt} больше нет — копия для проверяющего из репозитория проекта ${tempDir}`);
    });

    it("not merged, the branch kept, the report names no commit: the copy is at the worktree's branch tip", async () => {
      const { commit } = await executorInWorktree({ report: () => "Сделано, всё работает.\nПредлагаю следующим: нет", deleteBranch: false, merge: false });
      await relay!.reconcileNow();
      await relay!.reconcileNow();
      const reviewer = reviewers()[0]!;
      const copyDir = fake.workspaces.get(reviewer.workspaceId)!.dir;
      expect(sh(copyDir, "rev-parse", "HEAD")).toBe(commit);
      expect(sh(tempDir, "rev-parse", "main")).not.toBe(commit);
      expect(relay!.state.listEvents({ type: "error" })).toEqual([]);
    });

    it("Paseo already archived the executor's workspace: the copy comes from the task project's repository", async () => {
      const { executor, commit } = await executorInWorktree({ report: (c) => `Сделано: коммит ${c.slice(0, 8)}.\nПредлагаю следующим: нет`, deleteBranch: true, merge: true });
      fake.workspaces.delete(executor.workspaceId);
      await relay!.reconcileNow();
      await relay!.reconcileNow();
      const reviewer = reviewers()[0]!;
      expect(reviewer.provider.startsWith("codex/")).toBe(true);
      expect(sh(fake.workspaces.get(reviewer.workspaceId)!.dir, "rev-parse", "HEAD")).toBe(commit);
      expect(reviewer.prompt).toContain("Рабочего места исполнителя больше нет");
      expect(relay!.state.listEvents({ type: "error" })).toEqual([]);
    });

    it("no copy can be made: the reviewer starts in a folder that exists, not in the removed worktree", async () => {
      preset("Review Claude", "claude");
      const { make } = board();
      const work = make("Work");
      await writeConfig({ executors: { PLG: { preset: "Dev", reviewPresets: ["Review Claude", "Review Codex"] } } });
      start();
      await relay!.reconcileNow();
      const executor = fake.created[0]!;
      const gone = join(tempDir, "worktrees", "never-there");
      fake.workspaces.set(executor.workspaceId, { kind: "worktree", dir: gone });
      // The project folder is not a git repository any more: nothing to copy.
      await rm(join(tempDir, ".git"), { recursive: true, force: true });
      await agentSays(executor.agentId, work.id, "Сделано.\nПредлагаю следующим: нет");
      domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
      await turnEnds(executor.agentId);
      await relay!.reconcileNow();
      await relay!.reconcileNow();
      const reviewer = reviewers()[0]!;
      expect(reviewer.provider.startsWith("codex/")).toBe(true);
      expect(reviewer.workspaceId).not.toBe(executor.workspaceId);
      expect(existsSync(fake.workspaces.get(reviewer.workspaceId)!.dir)).toBe(true);
      expect(relay!.state.listEvents({ type: "error" })).toEqual([]);
    });
  });

  it("83, 84: owner messages — decisions batched per 15 minutes, one per task until answered, exit 3 is «queued», the digest once a day", async () => {
    const db = store.db;
    initOutbox(db);
    let at = Date.parse("2026-12-26T10:00:00.000Z");
    const sent: [string, string][] = [];
    const events: string[] = [];
    let answered = false;
    const flush = () => flushOutbox({
      db, chainId: "factory", now: at, passAt: at,
      send: async (key, text) => (sent.push([key, text]), "queued"),
      ownerAnsweredSince: () => answered,
      event: (text) => void events.push(text),
    });
    const decision = (key: string, task: string) => putNotice(db, { key, chainId: "factory", taskKey: task, channel: "decision", text: `«T» (${task}): решите` }, at);

    decision("a", "PLG-5");
    expect(await flush()).toBeNull();
    expect(sent).toEqual([["PLG-5", "«T» (PLG-5): решите"]]);
    expect(events.at(-1)).toContain("в очереди Telegram");

    at += 60_000;
    decision("b", "PLG-6");
    decision("c", "PLG-7");
    decision("d", "PLG-5"); // the owner has not answered PLG-5 yet
    const next = await flush();
    expect(sent).toHaveLength(1);
    expect(next).toBe(Date.parse("2026-12-26T10:15:00.000Z"));
    expect(events.some((e) => e.includes("на прошлое сообщение по PLG-5 ещё не ответили"))).toBe(true);
    at = next!;
    await flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]![1]).toMatch(/^Нужны решения \(2\):\n1\) «T» \(PLG-6\)/);

    // Digest: a permission counts only after 30 minutes and only while still emitted.
    putNotice(db, { key: "p1", chainId: "factory", taskKey: "PLG-8", channel: "digest", text: "ждёт разрешения", holdMinutes: 30 }, at);
    putNotice(db, { key: "f1", chainId: "factory", taskKey: "PLG-9", channel: "digest", text: "две попытки упали" }, at);
    at += 16 * 60_000;
    putNotice(db, { key: "p1", chainId: "factory", taskKey: "PLG-8", channel: "digest", text: "ждёт разрешения", holdMinutes: 30 }, at);
    await flush();
    expect(sent.at(-1)![1]).toBe("Сводка сбоев автоматики (агенты продолжают сами, ответ не нужен):\n1) две попытки упали");
    at += 20 * 60_000;
    putNotice(db, { key: "f2", chainId: "factory", taskKey: "PLG-9", channel: "digest", text: "ещё сбой" }, at);
    const count = sent.length;
    expect(await flush()).toBeGreaterThan(at); // the next digest is tomorrow
    expect(sent).toHaveLength(count);
    // p1 was not put by this pass — answered, gone (PLG-151).
    expect(db.prepare<[], { status: string | null }>("SELECT status FROM relay_outbox WHERE key = 'p1'").get()?.status).toBe("gone");
    expect(answered).toBe(false);
  });

  it("86: a finished card's workspace is not archived while an agent of someone else is alive in it", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    // Someone else (a coordinator, a manual session) works in the same workspace.
    fake.agents.set("stranger", { id: "stranger", status: "idle", provider: "claude", workspaceId: executor.workspaceId, updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    await agentSays(executor.agentId, work.id, "Готово.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "done", authorName: "You" });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.archivedWorkspaces).not.toContain(executor.workspaceId);
    expect(fake.archivedAgents).not.toContain("stranger");
    expect(relay!.state.listEvents({ type: "archive" }).some((e) => e.text.includes("агент не этой карточки"))).toBe(true);
  });

  it("PLG-266: a provider off in relay.json — its preset passed over with the reason in the feed, delegate told not to swap it in; the edit works without a restart", async () => {
    const { make } = board();
    const claude = preset("Dev Claude", "claude");
    const codex = domain.createPreset({ name: "Dev Codex", providerId: "codex", modelId: "gpt-6", reasoningLevel: "high", permissionMode: "auto", fallbackPresetIds: [claude.id] }).preset;
    const first = make("First");
    await writeConfig({ executors: { PLG: { preset: "Dev Codex", reviewPresets: ["Review Codex", "Dev Claude"] } }, providers: { codex: false } });
    const delegated: unknown[] = [];
    const original = domain.delegate.bind(domain);
    domain.delegate = (async (input: unknown, paseo: unknown) => {
      delegated.push(input);
      return original(input as never, paseo as never);
    }) as TasksDomain["delegate"];
    start();
    await relay!.reconcileNow();
    expect(fake.created.map((c) => c.provider.split("/")[0])).toEqual(["claude"]);
    expect(delegated[0]).toMatchObject({ taskId: first.id, presetId: claude.id, forkSkipProviders: ["codex"] });
    const launch = relay!.state.listEvents({ type: "launch" }).map((e) => e.text);
    expect(launch.join("\n")).toContain("«Dev Codex» пропущена: codex выключен в relay.json");
    // Switched on again: the next pass reads relay.json anew, the next task goes to Codex.
    await agentSays(fake.created[0]!.agentId, first.id, "Готово.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: first.id, status: "done", authorName: "You" });
    await turnEnds(fake.created[0]!.agentId);
    const second = make("Second");
    await writeConfig({ executors: { PLG: { preset: "Dev Codex", reviewPresets: ["Review Codex", "Dev Claude"] } }, providers: { codex: true } });
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    // The second executor on Codex (the handoff after the first report is on Claude).
    expect(delegated.find((d) => (d as { taskId: string }).taskId === second.id)).toMatchObject({ presetId: codex.id, forkSkipProviders: [] });
    expect(fake.created.map((c) => c.provider.split("/")[0])).toContain("codex");
  });

  it("PLG-266: a wrong value in providers — one error in the log and the relay waits, as with the rest of relay.json", async () => {
    const { make } = board();
    make("Work");
    await writeConfig({ providers: { codex: "off" } });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    start();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(0);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]![0])).toContain("providers.codex");
    errors.mockRestore();
  });

  it("74: relay status without relay.json says the relay is off", async () => {
    board();
    start();
    expect((await runTasksCli(["relay", "status"], store, domain, {})).stdout).toContain("выключена");
    expect((await runTasksCli(["relay", "pause"], store, domain, {})).exitCode).toBe(1);
  });
});

describe("relay: live agents", () => {
  it("reads every page, skips archived and closed, and confirms a run's agent missing from the list", async () => {
    const pages = [
      { entries: [{ agent: { id: "a1", status: "running", updatedAt: "x" } }, { agent: { id: "old", status: "idle", updatedAt: "x", archivedAt: "y" } }], pageInfo: { hasMore: true, nextCursor: "c2" } },
      { entries: [{ agent: { id: "a2", status: "closed", updatedAt: "x" } }], pageInfo: { hasMore: false, nextCursor: null } },
    ];
    const asked: unknown[] = [];
    const paseo = {
      agents: {
        list: async (options: unknown) => {
          asked.push(options);
          return pages[asked.length - 1]!;
        },
        ref: (id: string) => ({ refresh: async () => (id === "a3" ? { agent: { id, status: "idle", updatedAt: "x", pendingPermissions: [{ id: "p" }] } } : null) }),
      },
    };
    const live = await loadLiveAgents(paseo as never);
    expect([...live.keys()]).toEqual(["a1"]);
    expect(asked).toEqual([{ page: { limit: 200 } }, { page: { limit: 200, cursor: "c2" } }]);
    await confirmRunAgents(paseo as never, live, ["a1", "a3", "gone"]);
    expect([...live.keys()]).toEqual(["a1", "a3"]);
    expect(live.get("a3")!.pendingPermissionIds).toEqual(["p"]);
  });

});

describe("relay: watching the domain", () => {
  it("returns results and errors of the original unchanged and queues a reconcile", async () => {
    const calls: string[] = [];
    const domain = {
      updateTask: (input: { taskId: string }) => ({ ok: true, id: input.taskId }),
      createComment: async () => {
        throw new Error("boom");
      },
      boardMove: () => {
        throw new Error("sync boom");
      },
      listTasks: () => "untouched",
    };
    const unwatch = watchDomain(domain as never, () => calls.push("change"));
    expect(domain.updateTask({ taskId: "x" })).toEqual({ ok: true, id: "x" });
    await expect(domain.createComment()).rejects.toThrow("boom");
    expect(() => domain.boardMove()).toThrow("sync boom");
    expect(domain.listTasks()).toBe("untouched");
    await Promise.resolve();
    expect(calls).toHaveLength(3);
    unwatch();
    domain.updateTask({ taskId: "y" });
    expect(calls).toHaveLength(3);
  });
});
