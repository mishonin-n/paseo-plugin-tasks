// Fork: a task waits for other tasks (PLG-16 → PLG-157, design/README.md §15, §20 п. 30–36, FORK.md).
// The field «blocked-by» is the fork's own table `task_blocks` (CREATE TABLE IF NOT EXISTS here, outside
// MIGRATIONS and FORK_COLUMNS). A blocked task stands in Todo with `waiting` (the mark); the queue and
// todoMin pass it by while a row is open (relay/decide.ts `isBlocked`). After every change of a task
// (`watchBlocks`, installed by startRelay whether relay.json exists or not) and on every relay pass
// (`settleBlocks`): a blocker Done closes its row; the last one closes → `waiting` off and «Дождалась …»;
// a blocker Canceled or deleted → `waiting` → `rethink` and «пересмотри». A blocker gets the priority of
// the task that waits for it, up the chain, never lowered.
// CLI: `paseo-tasks block KEY --by KEY [--by …] --reason "…"`, `unblock KEY [--by KEY]`, `blocks KEY`;
// MCP: tasks_block, tasks_unblock, tasks_blocks. Connected from server/cli-runner.ts and server/bridge.ts.
import type { CliRunResult } from "../cli-runner";
import type { TasksApiStore, TasksDomain } from "../domain";
import type { PluginDatabase } from "../sqlite";
import type { Task as ApiTask } from "../../shared/contract";
import { STATUS_LABELS, TASK_PRIORITIES, type TaskPriority, type TaskStatus } from "../../shared/constants";
import { labelName, readRelayConfig, type LabelKey } from "../relay/config";
import { formatWaitTime } from "../../shared/wait-time";
import { waitTimeZone } from "./wait-until";

// done / canceled / removed — the blocker closed or is gone; unblocked — taken off by hand;
// closed — the waiting task itself was closed or deleted.
export type BlockResolution = "done" | "canceled" | "removed" | "unblocked" | "closed";

export interface BlockRow {
  id: number;
  taskId: string;
  blockerId: string;
  // The blocker's key when the row was written: a deleted blocker is still named.
  blockerKey: string;
  reason: string | null;
  createdByThreadId: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolution: BlockResolution | null;
  // The owner wait this row was last warned of (PLG-264, `ownerWaitNote`): «id|why», null — none.
  ownerNote: string | null;
}

// From these a task goes to Todo to wait; On Hold waits for people, In Review for its check.
const BLOCK_FROM: readonly TaskStatus[] = ["backlog", "todo", "in_progress"];
const CLOSED: readonly TaskStatus[] = ["done", "canceled"];
// Author of the comments and label changes the code makes itself (upstream's system author).
export const DEPS_AUTHOR = "Tasks";

// ── Table ───────────────────────────────────────────────────────────────

const ready = new WeakSet<PluginDatabase>();

export function ensureBlocksTable(db: PluginDatabase): void {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS task_blocks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    blocker_id TEXT NOT NULL,
    blocker_key TEXT NOT NULL,
    reason TEXT,
    created_by_thread_id TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    resolution TEXT
  )`);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS task_blocks_open_pair ON task_blocks(task_id, blocker_id) WHERE resolved_at IS NULL");
  db.exec("CREATE INDEX IF NOT EXISTS task_blocks_blocker ON task_blocks(blocker_id)");
  // PLG-264: a column added to the fork's own table (installed boards have the table without it).
  const columns = db.prepare("PRAGMA table_info(task_blocks)").all() as { name: string }[];
  if (!columns.some((c) => c.name === "owner_note")) db.exec("ALTER TABLE task_blocks ADD COLUMN owner_note TEXT");
  ready.add(db);
}

interface RawRow {
  id: number;
  task_id: string;
  blocker_id: string;
  blocker_key: string;
  reason: string | null;
  created_by_thread_id: string | null;
  created_at: string;
  resolved_at: string | null;
  resolution: string | null;
  owner_note?: string | null;
}

const toRow = (r: RawRow): BlockRow => ({
  id: Number(r.id),
  taskId: r.task_id,
  blockerId: r.blocker_id,
  blockerKey: r.blocker_key,
  reason: r.reason,
  createdByThreadId: r.created_by_thread_id,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
  resolution: r.resolution as BlockResolution | null,
  ownerNote: r.owner_note ?? null,
});

export interface BlocksTable {
  listOpen(): BlockRow[];
  openFor(taskId: string): BlockRow[];
  waitersOf(blockerId: string): BlockRow[];
  // Every row of the task, oldest first (resolved ones too).
  historyOf(taskId: string): BlockRow[];
  add(row: { taskId: string; blockerId: string; blockerKey: string; reason: string | null; createdByThreadId: string | null; createdAt: string; ownerNote?: string | null }): boolean;
  resolve(id: number, resolution: BlockResolution, at: string): void;
  setOwnerNote(id: number, note: string | null): void;
}

export function blocksTable(db: PluginDatabase): BlocksTable {
  ensureBlocksTable(db);
  const all = (sql: string, ...params: unknown[]) => (db.prepare(sql).all(...params) as RawRow[]).map(toRow);
  return {
    listOpen: () => all("SELECT * FROM task_blocks WHERE resolved_at IS NULL ORDER BY id"),
    openFor: (taskId) => all("SELECT * FROM task_blocks WHERE task_id = ? AND resolved_at IS NULL ORDER BY id", taskId),
    waitersOf: (blockerId) => all("SELECT * FROM task_blocks WHERE blocker_id = ? AND resolved_at IS NULL ORDER BY id", blockerId),
    historyOf: (taskId) => all("SELECT * FROM task_blocks WHERE task_id = ? ORDER BY id", taskId),
    add(row) {
      const result = db
        .prepare(
          "INSERT OR IGNORE INTO task_blocks (task_id, blocker_id, blocker_key, reason, created_by_thread_id, created_at, owner_note) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(row.taskId, row.blockerId, row.blockerKey, row.reason, row.createdByThreadId, row.createdAt, row.ownerNote ?? null);
      return result.changes > 0;
    },
    setOwnerNote(id, note) {
      db.prepare("UPDATE task_blocks SET owner_note = ? WHERE id = ?").run(note, id);
    },
    resolve(id, resolution, at) {
      db.prepare("UPDATE task_blocks SET resolved_at = ?, resolution = ? WHERE id = ? AND resolved_at IS NULL").run(at, resolution, id);
    },
  };
}

// ── Facts for the relay and the board ───────────────────────────────────

export interface TaskBlocks {
  // Open rows: what the task still waits for.
  open: { taskId: string; key: string; status: TaskStatus | null; reason: string | null }[];
  // How the last whole wait ended (when nothing is open) — see `episodeOutcome`.
  lastResolution: BlockResolution | null;
  resolvedAt: string | null;
}

/**
 * The last wait of a task: its rows from the one opened after all earlier rows had closed. A wait
 * opened by `block` while another row is open goes on as the same wait. Rows of the task in creation
 * order (`historyOf`).
 */
export function lastEpisode(rows: readonly BlockRow[]): BlockRow[] {
  let start = 0;
  let closedBy: string | null = "";
  rows.forEach((row, index) => {
    // All rows before this one had closed when it was written: a new wait starts here.
    if (index > 0 && closedBy !== null && row.createdAt >= closedBy) start = index;
    closedBy = row.resolvedAt === null || closedBy === null ? null : row.resolvedAt > closedBy ? row.resolvedAt : closedBy;
  });
  return rows.slice(start);
}

/**
 * How a whole wait ended (nothing open): a blocker canceled or deleted on the way outweighs the others
 * Done (§15, п. 35 — the task is rethought, not «все Done»); else Done, or taken off by hand. The time is
 * the last row's. Null while a row is open or for a wait closed only with its task.
 */
export function episodeOutcome(rows: readonly BlockRow[]): { resolution: BlockResolution; at: string } | null {
  if (rows.length === 0 || rows.some((r) => r.resolvedAt === null)) return null;
  const at = rows.reduce((max, r) => (r.resolvedAt! > max ? r.resolvedAt! : max), rows[0]!.resolvedAt!);
  const gone = rows.filter((r) => r.resolution === "canceled" || r.resolution === "removed").at(-1);
  if (gone) return { resolution: gone.resolution!, at };
  if (rows.some((r) => r.resolution === "done")) return { resolution: "done", at };
  if (rows.some((r) => r.resolution === "unblocked")) return { resolution: "unblocked", at };
  return { resolution: "closed", at };
}

/** Per task with a row: open blockers and how the last whole wait ended. */
export function blocksByTask(store: TasksApiStore): Map<string, TaskBlocks> {
  ensureBlocksTable(store.db);
  const rows = (store.db.prepare("SELECT * FROM task_blocks ORDER BY id").all() as RawRow[]).map(toRow);
  const byTask = new Map<string, BlockRow[]>();
  for (const row of rows) byTask.set(row.taskId, [...(byTask.get(row.taskId) ?? []), row]);
  const out = new Map<string, TaskBlocks>();
  for (const [taskId, history] of byTask) {
    const open = history
      .filter((r) => r.resolvedAt === null)
      .map((r) => {
        const blocker = store.tasks.getTask(r.blockerId);
        return { taskId: r.blockerId, key: blocker?.key ?? r.blockerKey, status: blocker?.status ?? null, reason: r.reason };
      });
    const outcome = open.length === 0 ? episodeOutcome(lastEpisode(history)) : null;
    out.set(taskId, { open, lastResolution: outcome?.resolution ?? null, resolvedAt: outcome?.at ?? null });
  }
  return out;
}

/** The board's marks (tasks.blocks): open blockers of each waiting task. */
export function boardBlocks(store: TasksApiStore): { taskId: string; blockers: { key: string; status: string | null }[] }[] {
  const out: { taskId: string; blockers: { key: string; status: string | null }[] }[] = [];
  for (const [taskId, entry] of blocksByTask(store)) {
    if (entry.open.length === 0) continue;
    out.push({ taskId, blockers: entry.open.map((b) => ({ key: b.key, status: b.status })) });
  }
  return out;
}

// ── Labels ──────────────────────────────────────────────────────────────

function labelId(store: TasksApiStore, projectId: string, key: LabelKey): string {
  const loaded = readRelayConfig(store.dataDir);
  const name = loaded.status === "ok" ? labelName(loaded.config, key) : key;
  const found = store.tasks.listLabels(projectId).find((l) => l.name.toLowerCase() === name.toLowerCase());
  return found ? found.id : store.tasks.createLabel({ projectId, name, color: key === "rethink" ? "orange" : "gray" }).id;
}

/**
 * The wait until a time (PLG-35, `relay_waits`) still ahead for the task: its time, else null. `waiting`
 * is one label for both waits — the end of one keeps it while the other is on (§15, §15a).
 */
export function pendingTimeWait(store: TasksApiStore, taskId: string, now = Date.now()): string | null {
  const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_waits'").get();
  if (!exists) return null;
  const row = store.db.prepare("SELECT until FROM relay_waits WHERE task_id = ?").get(taskId) as { until: string } | undefined;
  return row && Date.parse(row.until) > now ? row.until : null;
}

function timeNote(store: TasksApiStore, task: Pick<ApiTask, "projectId">, until: string | null): string {
  if (!until) return "";
  const prefix = store.tasks.getProject(task.projectId)?.prefix;
  const zone = prefix === undefined ? waitTimeZone(store.dataDir) : waitTimeZone(store.dataDir, prefix);
  return ` \`waiting\` остаётся: ещё ждёт срока ${formatWaitTime(until, zone)} (\`--wait-until\`).`;
}

function comment(store: TasksApiStore, taskId: string, body: string, authorName = DEPS_AUTHOR): void {
  store.tasks.createComment({ taskId, kind: "system", authorName, presetName: null, threadId: null, body });
}

const priorityRank = (priority: string) => {
  const index = (TASK_PRIORITIES as readonly string[]).indexOf(priority);
  return index < 0 ? TASK_PRIORITIES.length : index;
};

// ── Cycle ───────────────────────────────────────────────────────────────

/** The path blocker → … → task over open rows, if the task is reached (a cycle once task waits for blocker). */
export function cyclePath(table: BlocksTable, taskId: string, blockerId: string): string[] | null {
  if (taskId === blockerId) return [taskId];
  const open = table.listOpen();
  const next = new Map<string, string[]>();
  for (const row of open) next.set(row.taskId, [...(next.get(row.taskId) ?? []), row.blockerId]);
  const from = new Map<string, string>();
  const seen = new Set<string>([blockerId]);
  const queue = [blockerId];
  while (queue.length > 0) {
    const at = queue.shift()!;
    for (const to of next.get(at) ?? []) {
      if (seen.has(to)) continue;
      seen.add(to);
      from.set(to, at);
      if (to === taskId) {
        const path = [to];
        let step = to;
        while (from.has(step)) {
          step = from.get(step)!;
          path.unshift(step);
        }
        return path;
      }
      queue.push(to);
    }
  }
  return null;
}

// ── Owner wait down the chain (PLG-264) ─────────────────────────────────
// A blocker that itself waits for the owner or a decision (label owner, approve or question, or status
// On Hold) passes that wait on to every task that waits for it — skills ahq-owner-zones, ahq-product,
// ahq-director (31.12): «ожидание владельца по `block` не передаётся». Not refused: `block` says it in
// its output and comment, the settle says it in the waiting tasks when the label or On Hold appears later.

const OWNER_WAIT_LABELS: readonly LabelKey[] = ["owner", "approve", "question"];

export interface OwnerWait {
  // The task that waits for the owner: the blocker itself or one it waits for, down the open rows.
  source: { taskId: string; key: string };
  // «метка `owner`», «метки `approve`, `question`; статус On Hold».
  why: string;
  // Keys between the waiting task and the source, the blocker first; empty when the blocker is the source.
  via: string[];
}

/** Why the task itself waits for the owner or a decision; null when it does not. */
export function ownerWaitWhy(store: TasksApiStore, taskId: string): string | null {
  const task = store.tasks.getTask(taskId);
  if (!task || CLOSED.includes(task.status)) return null;
  const loaded = readRelayConfig(store.dataDir);
  const names = OWNER_WAIT_LABELS.map((key) => (loaded.status === "ok" ? labelName(loaded.config, key) : key));
  const have = new Set(store.tasks.listLabelsForTask(taskId).map((l) => l.name.toLowerCase()));
  const labels = names.filter((name) => have.has(name.toLowerCase()));
  const parts = [
    ...(labels.length > 0 ? [`${labels.length > 1 ? "метки" : "метка"} ${labels.map((l) => `\`${l}\``).join(", ")}`] : []),
    ...(task.status === "on_hold" ? [`статус ${STATUS_LABELS.on_hold}`] : []),
  ];
  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * The owner wait a task gets by waiting for `blockerId`: the blocker's own, else the nearest one down its
 * open rows (A waits for B, B for C, C has `owner` → C, via B). Null when none is on the way.
 */
export function ownerWaitThrough(store: TasksApiStore, table: BlocksTable, blockerId: string, whyOf: (taskId: string) => string | null = (id) => ownerWaitWhy(store, id)): OwnerWait | null {
  const next = new Map<string, string[]>();
  for (const row of table.listOpen()) next.set(row.taskId, [...(next.get(row.taskId) ?? []), row.blockerId]);
  const from = new Map<string, string>();
  const seen = new Set<string>([blockerId]);
  const queue = [blockerId];
  while (queue.length > 0) {
    const at = queue.shift()!;
    const why = whyOf(at);
    if (why) {
      const path = [at];
      while (from.has(path[0]!)) path.unshift(from.get(path[0]!)!);
      const keyOf = (id: string) => store.tasks.getTask(id)?.key ?? id;
      return { source: { taskId: at, key: keyOf(at) }, why, via: path.slice(0, -1).map(keyOf) };
    }
    for (const to of next.get(at) ?? []) {
      if (seen.has(to)) continue;
      seen.add(to);
      from.set(to, at);
      queue.push(to);
    }
  }
  return null;
}

/** What a row remembers of the owner wait it was warned of: a new one (another source or reason) warns again. */
export const ownerWaitNote = (wait: OwnerWait | null): string | null => (wait ? `${wait.source.taskId}|${wait.why}` : null);

/** «DST-47 ждёт владельца или решения (метка `owner`) — ожидание перейдёт на DST-57.» and what to do instead. */
export function ownerWaitLine(wait: OwnerWait, waitingKey: string): string {
  const via = wait.via.length > 0 ? ` через ${wait.via.join(", ")}` : "";
  return (
    `${wait.source.key} ждёт владельца или решения (${wait.why}) — ожидание перейдёт на ${waitingKey}${via}. ` +
    `Ожидание владельца по \`block\` не передаётся (ahq-owner-zones): жди её, только если ${waitingKey} нужен сам ответ владельца; ` +
    `нужен её код — строка \`База: <её ветка>\` без \`block\`; нужна приёмка владельца — перенеси этот пункт в задачу, где он и так обязателен.`
  );
}

// ── Settle ──────────────────────────────────────────────────────────────

export interface SettleChange {
  taskId: string;
  kind: "waited" | "rethink" | "priority" | "closed" | "owner";
  text: string;
}

/**
 * Closes the rows whose blocker is Done, Canceled or gone; takes `waiting` off a task whose last blocker
 * is Done («Дождалась …»), turns it into `rethink` when a blocker was canceled or deleted; raises a
 * blocker's priority to the waiting task's; says in a waiting task that its blocker (or one down the
 * chain) now waits for the owner (PLG-264). Idempotent: a second call with nothing new does nothing.
 */
export function settleBlocks(store: TasksApiStore, domain: TasksDomain, now = Date.now()): SettleChange[] {
  const table = blocksTable(store.db);
  const at = new Date(now).toISOString();
  const changes: SettleChange[] = [];
  const resolvedNow = new Map<string, { row: BlockRow; resolution: BlockResolution }[]>();

  for (const row of table.listOpen()) {
    const task = store.tasks.getTask(row.taskId);
    if (!task || CLOSED.includes(task.status)) {
      table.resolve(row.id, "closed", at);
      continue;
    }
    const blocker = store.tasks.getTask(row.blockerId);
    const resolution: BlockResolution | null = !blocker ? "removed" : blocker.status === "done" ? "done" : blocker.status === "canceled" ? "canceled" : null;
    if (!resolution) continue;
    table.resolve(row.id, resolution, at);
    resolvedNow.set(row.taskId, [...(resolvedNow.get(row.taskId) ?? []), { row, resolution }]);
  }

  for (const [taskId, closed] of resolvedNow) {
    const task = store.tasks.getTask(taskId);
    if (!task) continue;
    const left = table.openFor(taskId);
    const labels = new Set(store.tasks.listTaskLabels(taskId).map((l) => l.labelId));
    const waiting = labelId(store, task.projectId, "waiting");
    // A wait until a time still ahead keeps the shared label (PLG-35): the relay takes it off at the time.
    const until = left.length === 0 ? pendingTimeWait(store, taskId, now) : null;
    const gone = closed.filter((c) => c.resolution !== "done");
    if (gone.length > 0) {
      labels.add(labelId(store, task.projectId, "rethink"));
      if (left.length === 0 && !until) labels.delete(waiting);
      domain.updateTask({ taskId, labelIds: [...labels], authorName: DEPS_AUTHOR });
      const what = gone.map((c) => `${c.row.blockerKey} ${c.resolution === "canceled" ? "отменена" : "удалена"}`).join(", ");
      const doneNow = closed.filter((c) => c.resolution === "done").map((c) => c.row.blockerKey);
      const also = doneNow.length > 0 ? ` ${doneNow.join(", ")} — Done.` : "";
      const still = left.length > 0 ? ` Ещё ждёт ${left.map((r) => r.blockerKey).join(", ")}.` : "";
      const text = `${what} — пересмотри, нужна ли задача и что делать без неё. Метка \`rethink\`: в очередь — после разбора (снять \`rethink\` или отложить).${also}${still}${timeNote(store, task, until)}`;
      comment(store, taskId, text);
      changes.push({ taskId, kind: "rethink", text });
      continue;
    }
    if (left.length > 0) continue; // п. 34: one of two is Done — waits on, no comment
    if (!until) labels.delete(waiting);
    domain.updateTask({ taskId, labelIds: [...labels], authorName: DEPS_AUTHOR });
    const keys = closed.map((c) => c.row.blockerKey).join(", ");
    // A blocker canceled or deleted earlier in this wait: not «все Done» — the task is still rethought (п. 35).
    const episode = lastEpisode(table.historyOf(taskId));
    const outcome = episodeOutcome(episode);
    const earlier = episode.filter((r) => r.resolution === "canceled" || r.resolution === "removed");
    let text: string;
    if (outcome && (outcome.resolution === "canceled" || outcome.resolution === "removed")) {
      const what = earlier.map((r) => `${r.blockerKey} ${r.resolution === "canceled" ? "отменена" : "удалена"}`).join(", ");
      const rethinkOn = labels.has(labelId(store, task.projectId, "rethink"));
      text = `Дождалась ${keys}, но ${what} раньше — пересмотр остаётся: ${rethinkOn ? "в очередь после разбора (снять `rethink` или отложить)" : "`rethink` уже снят, продолжение — пересмотром"}.${until ? timeNote(store, task, until) : " Блокирующих задач больше нет, `waiting` снята."}`;
      comment(store, taskId, text);
      changes.push({ taskId, kind: "rethink", text });
      continue;
    }
    text = until
      ? `Дождалась ${keys}: все блокирующие задачи Done.${timeNote(store, task, until)}`
      : `Дождалась ${keys}: все блокирующие задачи Done, \`waiting\` снята — задача снова к работе${task.status === "todo" ? " (первой в очереди эстафеты, продолжение в том же рабочем месте и ветке)" : ""}.`;
    comment(store, taskId, text);
    changes.push({ taskId, kind: "waited", text });
  }

  // Priority goes up the chain: a few rounds settle A → B → C.
  for (let round = 0; round < 10; round += 1) {
    let raised = false;
    for (const row of table.listOpen()) {
      const task = store.tasks.getTask(row.taskId);
      const blocker = store.tasks.getTask(row.blockerId);
      if (!task || !blocker || CLOSED.includes(blocker.status)) continue;
      if (priorityRank(task.priority) >= priorityRank(blocker.priority)) continue;
      domain.updateTask({ taskId: blocker.id, priority: task.priority as TaskPriority, authorName: DEPS_AUTHOR });
      const text = `Приоритет ${blocker.priority} → ${task.priority}: её ждёт ${task.key} (${task.priority}).`;
      comment(store, blocker.id, text);
      changes.push({ taskId: blocker.id, kind: "priority", text });
      raised = true;
    }
    if (!raised) break;
  }

  // An owner wait that appeared down the chain (PLG-264): said once per row and wait, in the waiting task.
  const whyCache = new Map<string, string | null>();
  const whyOf = (id: string) => {
    if (!whyCache.has(id)) whyCache.set(id, ownerWaitWhy(store, id));
    return whyCache.get(id)!;
  };
  const warn = new Map<string, OwnerWait[]>();
  for (const row of table.listOpen()) {
    const wait = ownerWaitThrough(store, table, row.blockerId, whyOf);
    const note = ownerWaitNote(wait);
    if (note === row.ownerNote) continue;
    table.setOwnerNote(row.id, note);
    if (!wait) continue;
    const list = warn.get(row.taskId) ?? [];
    if (!list.some((w) => ownerWaitNote(w) === note)) list.push(wait);
    warn.set(row.taskId, list);
  }
  for (const [taskId, waits] of warn) {
    const task = store.tasks.getTask(taskId);
    if (!task) continue;
    const text = waits.map((w) => ownerWaitLine(w, task.key)).join("\n\n");
    comment(store, taskId, text);
    changes.push({ taskId, kind: "owner", text });
  }
  return changes;
}

// Task changes from the UI, CLI and MCP go through these domain methods (as relay/index.ts watchDomain).
const SETTLE_AFTER = ["updateTask", "boardMove", "deleteTask", "moveTaskToProject", "createTask"] as const;

/**
 * Settles the blocks after every change of a task; installed by startRelay before the relay's own
 * watch, so it works without relay.json too (§20 п. 36). The settle's own updates do not settle again.
 */
export function watchBlocks(store: TasksApiStore, domain: TasksDomain, log: (message: string) => void = () => {}): () => void {
  const target = domain as unknown as Record<string, unknown>;
  const originals = new Map<string, unknown>();
  let settling = false;
  const settle = () => {
    if (settling) return;
    settling = true;
    try {
      settleBlocks(store, domain);
    } catch (error) {
      log(`зависимости не сверены: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      settling = false;
    }
  };
  for (const name of SETTLE_AFTER) {
    const original = target[name];
    if (typeof original !== "function") continue;
    originals.set(name, original);
    target[name] = function settled(this: unknown, ...args: unknown[]) {
      const result = (original as (...a: unknown[]) => unknown).apply(this ?? domain, args);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        return (result as Promise<unknown>).then((value) => {
          settle();
          return value;
        });
      }
      if (!settling) settle();
      return result;
    };
  }
  return () => {
    for (const [name, original] of originals) target[name] = original;
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────

export const BLOCKS_HELP = `  block <key> --by <key> [--by <key> …] --reason "…"
                                      The task waits for other tasks: Todo with \`waiting\` (from Backlog or In Progress;
                                      On Hold, In Review, Done refused), out of the relay's queue and todoMin until all of
                                      them are Done («Дождалась …», then first in the queue). A blocker Canceled or deleted
                                      → \`rethink\`. A cycle or a closed blocker is refused without changes. A blocker that
                                      waits for the owner (label owner, approve, question or On Hold, itself or down its
                                      chain) is taken, with a warning in the output and the comment («… ждёт владельца»)
  unblock <key> [--by <key> …]         Take the wait off now (all blockers without --by)
  blocks <key>                         What the task waits for (status, labels, owner wait) and who waits for it`;

export const BLOCKS_COMMANDS = ["block", "unblock", "blocks"] as const;

export interface BlocksCliContext {
  store: TasksApiStore;
  domain: TasksDomain;
  wantJson: boolean;
  invokingThreadId: string | undefined;
  now?: number;
  flag(name: string, ...aliases: string[]): string | undefined;
  repeatable(name: string, ...aliases: string[]): string[];
  resolveTask(address: string): ApiTask;
  fail(message: string, code: string): never;
}

export function isBlocksCommand(cmd0: string | undefined): boolean {
  return (BLOCKS_COMMANDS as readonly string[]).includes(cmd0 ?? "");
}

const statusName = (status: TaskStatus | null) => (status ? STATUS_LABELS[status] : "удалена");

export function runBlocksCli(cmd0: string, target: string | undefined, ctx: BlocksCliContext): CliRunResult {
  if (!target) ctx.fail("missing required <key-or-id>", "missing_required");
  const task = ctx.resolveTask(target!);
  const table = blocksTable(ctx.store.db);
  const authorName = ctx.invokingThreadId ? `agent (${ctx.invokingThreadId})` : "cli";
  const now = ctx.now ?? Date.now();
  const at = new Date(now).toISOString();
  const out = (payload: unknown, text: string): CliRunResult => ({ exitCode: 0, stdout: ctx.wantJson ? JSON.stringify(payload) : text });

  if (cmd0 === "blocks") {
    // PLG-264: the blockers' labels and status, and the owner wait the task gets through each of them.
    const waitsFor = table.openFor(task.id).map((r) => {
      const b = ctx.store.tasks.getTask(r.blockerId);
      const labels = b ? ctx.store.tasks.listLabelsForTask(b.id).map((l) => l.name) : [];
      const wait = b ? ownerWaitThrough(ctx.store, table, b.id) : null;
      return {
        key: b?.key ?? r.blockerKey,
        status: b?.status ?? null,
        labels,
        reason: r.reason,
        since: r.createdAt,
        ownerWait: wait ? { key: wait.source.key, why: wait.why, via: wait.via } : null,
      };
    });
    const waitedBy = table.waitersOf(task.id).map((r) => {
      const w = ctx.store.tasks.getTask(r.taskId);
      return { key: w?.key ?? r.taskId, status: w?.status ?? null, reason: r.reason, since: r.createdAt };
    });
    const lines = [
      waitsFor.length > 0 ? `${task.key} ждёт:` : `${task.key} не ждёт других задач.`,
      ...waitsFor.map((w) => {
        const labels = w.labels.length > 0 ? `; метки ${w.labels.join(", ")}` : "";
        const owner = w.ownerWait
          ? `\n    ждёт владельца или решения${w.ownerWait.key === w.key ? "" : ` через ${[...w.ownerWait.via.slice(1), w.ownerWait.key].join(", ")}`} (${w.ownerWait.why})`
          : "";
        return `  ${w.key} (${statusName(w.status)}${labels})${w.reason ? ` — ${w.reason}` : ""}${owner}`;
      }),
      ...(waitedBy.length > 0 ? [`Её ждут:`, ...waitedBy.map((w) => `  ${w.key} (${statusName(w.status)})${w.reason ? ` — ${w.reason}` : ""}`)] : []),
    ];
    return out({ key: task.key, waitsFor, waitedBy }, lines.join("\n"));
  }

  if (cmd0 === "unblock") {
    const wanted = ctx.repeatable("by").map((address) => ctx.resolveTask(address).id);
    const open = table.openFor(task.id);
    const rows = wanted.length > 0 ? open.filter((r) => wanted.includes(r.blockerId)) : open;
    if (rows.length === 0) ctx.fail(`${task.key} does not wait for ${wanted.length > 0 ? "these tasks" : "other tasks"}`, "not_blocked");
    const left = open.filter((r) => !rows.includes(r));
    // A wait until a time still ahead keeps `waiting` (PLG-35).
    const until = left.length === 0 ? pendingTimeWait(ctx.store, task.id, now) : null;
    const updated = ctx.store.transaction(() => {
      for (const row of rows) table.resolve(row.id, "unblocked", at);
      if (left.length > 0 || until) return null;
      const labels = new Set(ctx.store.tasks.listTaskLabels(task.id).map((l) => l.labelId));
      labels.delete(labelId(ctx.store, task.projectId, "waiting"));
      const result = ctx.domain.updateTask({ taskId: task.id, labelIds: [...labels], authorName });
      if (!result.ok) throw new Error(result.error.message);
      return result.task;
    });
    const text = `Ожидание ${rows.map((r) => r.blockerKey).join(", ")} снято вручную${left.length > 0 ? `; ещё ждёт ${left.map((r) => r.blockerKey).join(", ")}` : until ? "" : " — `waiting` снята, задача снова к работе"}.${timeNote(ctx.store, task, until)}`;
    comment(ctx.store, task.id, text, authorName);
    return out({ key: task.key, task: updated, waitsFor: left.map((r) => r.blockerKey) }, `${task.key}: ${text}`);
  }

  // block
  if (task.idea) ctx.fail(`${task.key} is a proposal (idea); accept it first`, "not_a_task");
  const by = ctx.repeatable("by");
  if (by.length === 0) ctx.fail("block needs --by <key> (the task it waits for)", "missing_required");
  const reason = ctx.flag("reason")?.trim() ?? "";
  if (!reason) ctx.fail('block needs --reason "…" (why it waits — it goes to the comment)', "missing_required");
  if (!BLOCK_FROM.includes(task.status)) {
    ctx.fail(`${task.key} is ${task.status}: a task waits for another from ${BLOCK_FROM.join(", ")} (On Hold waits for people, In Review for its check)`, "invalid_status");
  }
  const blockers: ApiTask[] = [];
  for (const address of by) {
    const blocker = ctx.resolveTask(address);
    if (blockers.some((b) => b.id === blocker.id)) continue;
    if (blocker.id === task.id) ctx.fail(`${task.key} cannot wait for itself`, "cycle");
    if (blocker.idea) ctx.fail(`${blocker.key} is a proposal (idea): nothing will close it`, "invalid_blocker");
    if (CLOSED.includes(blocker.status)) ctx.fail(`${blocker.key} is ${blocker.status}: there is nothing to wait for`, "blocker_closed");
    const path = cyclePath(table, task.id, blocker.id);
    if (path) {
      const keys = path.map((id) => ctx.store.tasks.getTask(id)?.key ?? id);
      ctx.fail(`cycle: ${keys.join(" ждёт ")}, so ${task.key} cannot wait for ${blocker.key}`, "cycle");
    }
    blockers.push(blocker);
  }
  // PLG-264: a blocker that waits for the owner (itself or down its chain) — said, not refused.
  const ownerWaits = blockers.map((blocker) => ownerWaitThrough(ctx.store, table, blocker.id));
  const updated = ctx.store.transaction(() => {
    const labels = new Set(ctx.store.tasks.listTaskLabels(task.id).map((l) => l.labelId));
    labels.add(labelId(ctx.store, task.projectId, "waiting"));
    const result = ctx.domain.updateTask({ taskId: task.id, ...(task.status !== "todo" ? { status: "todo" as const } : {}), labelIds: [...labels], authorName });
    if (!result.ok) throw new Error(result.error.message);
    blockers.forEach((blocker, index) => {
      table.add({ taskId: task.id, blockerId: blocker.id, blockerKey: blocker.key, reason, createdByThreadId: ctx.invokingThreadId ?? null, createdAt: at, ownerNote: ownerWaitNote(ownerWaits[index] ?? null) });
    });
    return result.task;
  });
  const keys = blockers.map((b) => b.key);
  const warned = ownerWaits.filter((w, i): w is OwnerWait => w !== null && ownerWaits.findIndex((o) => ownerWaitNote(o) === ownerWaitNote(w)) === i);
  const warnings = warned.map((w) => ownerWaitLine(w, task.key));
  const text = [
    `Ждёт ${keys.join(", ")}: ${reason}. Снимет код, когда ${keys.length > 1 ? "все будут" : "она будет"} Done; снять раньше — \`paseo-tasks unblock ${task.key}\`.`,
    ...warnings,
  ].join("\n\n");
  comment(ctx.store, task.id, text, authorName);
  settleBlocks(ctx.store, ctx.domain, now);
  const after = ctx.store.tasks.getTask(task.id);
  return out(
    {
      key: task.key,
      task: after ? { ...updated, priority: after.priority } : updated,
      waitsFor: table.openFor(task.id).map((r) => r.blockerKey),
      ownerWaits: warned.map((w) => ({ key: w.source.key, why: w.why, via: w.via, text: ownerWaitLine(w, task.key) })),
    },
    `${task.key}: ${text}`,
  );
}

// ── MCP (server/bridge.ts) ──────────────────────────────────────────────

const KEY = { type: "string", description: "Task key such as PLG-7" } as const;

export const BLOCKS_MCP_TOOLS = [
  {
    name: "tasks_block",
    description:
      "The task waits for other tasks: it goes to Todo with label waiting, out of the relay's queue until all blockers are Done; then the code takes the label off («Дождалась …») and the task is first in the queue. A blocker Canceled or deleted → label rethink. Refused (no changes) for a cycle, a closed blocker, or the task On Hold / In Review / Done. A blocker that waits for the owner or a decision (label owner, approve, question or On Hold, itself or down its chain) is taken with a warning (ownerWaits): the owner wait passes on to this task — block on it only if the task needs the owner's answer itself.",
    inputSchema: {
      type: "object",
      properties: {
        key: KEY,
        by: { type: "array", items: { type: "string" }, minItems: 1, description: "Keys of the tasks it waits for" },
        reason: { type: "string", description: "Why it waits (goes to the task's comment)" },
      },
      required: ["key", "by", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "tasks_unblock",
    description: "Take a wait for other tasks off now: the given blockers, or all of them without `by`.",
    inputSchema: {
      type: "object",
      properties: { key: KEY, by: { type: "array", items: { type: "string" }, description: "Blockers to take off; omit for all" } },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "tasks_blocks",
    description: "What the task waits for (open blockers with their status, labels, reason and the owner wait through each) and which tasks wait for it.",
    inputSchema: { type: "object", properties: { key: KEY }, required: ["key"], additionalProperties: false },
  },
] as const;

/** The CLI argv of a blocks MCP tool; null for other tools. */
export function blocksMcpArgv(tool: string, args: Record<string, unknown>): string[] | null {
  const by = Array.isArray(args.by) ? args.by.map(String).flatMap((k) => ["--by", k]) : [];
  const key = String(args.key ?? "");
  switch (tool) {
    case "tasks_block":
      return ["block", key, ...by, "--reason", String(args.reason ?? ""), "--json"];
    case "tasks_unblock":
      return ["unblock", key, ...by, "--json"];
    case "tasks_blocks":
      return ["blocks", key, "--json"];
    default:
      return null;
  }
}
