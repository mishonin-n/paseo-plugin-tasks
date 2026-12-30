// Relay state in its own tables (design/README.md §5). Created with
// CREATE TABLE IF NOT EXISTS, outside upstream MIGRATIONS and FORK_COLUMNS.
import { randomUUID } from "node:crypto";
import type { PluginDatabase } from "../sqlite";
import { initOutbox } from "./outbox";
import { CLOSED_WITH_DAEMON, SPAWN_FAILED } from "./restart";

// "product": the product of a direction answering questions from below (PLG-49).
export type RunRole = "executor" | "reviewer" | "handoff" | "product" | "director";
export type RunOutcome =
  | "reported"
  | "question"
  | "waiting"
  | "failed"
  | "stuck"
  | "canceled"
  | "silent"
  | "choice"
  | "none"
  | "accepted"
  | "returned"
  | "owner";
export type TurnOutcome = "completed" | "failed" | "canceled";

export interface RelayRun {
  id: string;
  chainId: string;
  role: RunRole;
  taskId: string;
  agentId: string | null;
  workspaceId: string | null;
  presetName: string | null;
  provider: string | null;
  attempt: number;
  reason: string | null;
  startedAt: string;
  endedAt: string | null;
  outcome: RunOutcome | null;
  detail: string | null;
  reportCommentId: string | null;
  suggestion: string | null;
  headBefore: string | null;
  turns: number;
  lastTurn: TurnOutcome | null;
  lastTurnAt: string | null;
  lastError: string | null;
  lastMessage: string | null;
  nudgeTurns: number | null;
  handedOffTo: string | null;
  // Reviewer's own temporary copy (JSON of ReviewCopy), removed when the run is over (§14.1).
  reviewCopy: string | null;
  // Where headBefore was read (JSON). With a reviewer copy: {"copy": [[worktree, head], …]} and
  // headBefore counts the code-writing moves of each worktree's HEAD (commits by the reviewer);
  // a commit by another agent in the shared project folder does not count (PLG-28). Without a
  // copy: the executor's folder and branch {"dir", "branch"}, headBefore its tip (§14.1).
  headRef: string | null;
  // Executor of a task with its own base (PLG-89): that branch and the commit the worktree started at.
  baseBranch: string | null;
  baseCommit: string | null;
}

export interface ChainState {
  chainId: string;
  asleepSince: string | null;
  firstTaskId: string | null;
  planMtimeSeen: number | null;
  lastJournal: string | null;
  // Todo/Backlog fingerprint the last handoff saw, so a refill wakes it once (§19b).
  refillSeen: string | null;
  // Newest owner comment already handed to a handoff (owner replies wake the chain).
  ownerSeen: string | null;
  // Pause from the button or `paseo-tasks relay pause` (null: relay.json decides).
  paused: boolean | null;
  pausedAt: string | null;
  pausedBy: string | null;
}

// Event feed (§19c): every decision of the relay is one row.
export type EventType =
  | "launch"
  | "run"
  | "verdict"
  | "status"
  | "backlog"
  | "choice"
  | "notify"
  | "comment"
  | "send"
  | "owner"
  | "archive"
  | "pause"
  | "sleep"
  | "error"
  | "note"
  // Written by agents with `paseo-tasks relay event` (server/fork/cli.ts): the factory engineer's duty run and daily review.
  | "duty"
  | "improve"
  // Leases of shared resources (PLG-199, server/fork/leases.ts): taken, renewed, released, expired, revoked, waits in the queue.
  | "lease";

export interface RelayEvent {
  id: number;
  at: string;
  chainId: string;
  taskId: string | null;
  taskKey: string | null;
  type: EventType;
  text: string;
  actor: string;
  dryRun: boolean;
}

export const RELAY_ACTOR = "relay";

// A task held in Todo with `waiting` until a moment (PLG-35): the relay takes the label off then.
export interface WaitRow {
  taskId: string;
  // ISO time (UTC) the wait ends.
  until: string;
  reason: string | null;
  setAt: string;
  setBy: string;
}

export interface ResumeRow {
  taskId: string;
  reason: string;
  workspaceId: string | null;
  reportCommentId: string | null;
  note: string | null;
  createdAt: string;
}

type RunRow = {
  id: string;
  chain_id: string;
  role: RunRole;
  task_id: string;
  agent_id: string | null;
  workspace_id: string | null;
  preset_name: string | null;
  provider: string | null;
  attempt: number;
  reason: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: RunOutcome | null;
  detail: string | null;
  report_comment_id: string | null;
  suggestion: string | null;
  head_before: string | null;
  turns: number;
  last_turn: TurnOutcome | null;
  last_turn_at: string | null;
  last_error: string | null;
  last_message: string | null;
  nudge_turns: number | null;
  handed_off_to: string | null;
  review_copy?: string | null;
  head_ref?: string | null;
  base_branch?: string | null;
  base_commit?: string | null;
};

const fromRow = (row: RunRow): RelayRun => ({
  id: row.id,
  chainId: row.chain_id,
  role: row.role,
  taskId: row.task_id,
  agentId: row.agent_id,
  workspaceId: row.workspace_id,
  presetName: row.preset_name,
  provider: row.provider,
  attempt: row.attempt,
  reason: row.reason,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  outcome: row.outcome,
  detail: row.detail,
  reportCommentId: row.report_comment_id,
  suggestion: row.suggestion,
  headBefore: row.head_before,
  turns: row.turns,
  lastTurn: row.last_turn,
  lastTurnAt: row.last_turn_at,
  lastError: row.last_error,
  lastMessage: row.last_message,
  nudgeTurns: row.nudge_turns,
  handedOffTo: row.handed_off_to,
  reviewCopy: row.review_copy ?? null,
  headRef: row.head_ref ?? null,
  baseBranch: row.base_branch ?? null,
  baseCommit: row.base_commit ?? null,
});

export function initRelaySchema(db: PluginDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_runs (
      id TEXT PRIMARY KEY,
      chain_id TEXT NOT NULL,
      role TEXT NOT NULL,
      task_id TEXT NOT NULL,
      agent_id TEXT,
      workspace_id TEXT,
      preset_name TEXT,
      provider TEXT,
      attempt INTEGER NOT NULL DEFAULT 1,
      reason TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      outcome TEXT,
      detail TEXT,
      report_comment_id TEXT,
      suggestion TEXT,
      head_before TEXT,
      turns INTEGER NOT NULL DEFAULT 0,
      last_turn TEXT,
      last_turn_at TEXT,
      last_error TEXT,
      last_message TEXT,
      nudge_turns INTEGER,
      handed_off_to TEXT
    );
    CREATE INDEX IF NOT EXISTS relay_runs_open ON relay_runs (chain_id, ended_at);
    CREATE INDEX IF NOT EXISTS relay_runs_agent ON relay_runs (agent_id);
    CREATE INDEX IF NOT EXISTS relay_runs_task ON relay_runs (task_id, started_at);
    CREATE TABLE IF NOT EXISTS relay_chain_state (
      chain_id TEXT PRIMARY KEY,
      asleep_since TEXT,
      first_task_id TEXT,
      plan_mtime_seen REAL,
      last_journal TEXT,
      refill_seen TEXT
    );
    CREATE TABLE IF NOT EXISTS relay_once (
      key TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS relay_resume (
      task_id TEXT PRIMARY KEY,
      reason TEXT NOT NULL,
      workspace_id TEXT,
      report_comment_id TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS relay_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      task_id TEXT,
      task_key TEXT,
      type TEXT NOT NULL,
      text TEXT NOT NULL,
      actor TEXT NOT NULL,
      dry_run INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS relay_waits (
      task_id TEXT PRIMARY KEY,
      until TEXT NOT NULL,
      reason TEXT,
      set_at TEXT NOT NULL,
      set_by TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relay_events_at ON relay_events (at);
    CREATE INDEX IF NOT EXISTS relay_events_chain ON relay_events (chain_id, at);
  `);
  // Columns added after a table was first created (own tables only, never upstream ones).
  const columns = db.prepare<[], { name: string }>("PRAGMA table_info(relay_chain_state)").all().map((c) => c.name);
  if (!columns.includes("refill_seen")) db.exec("ALTER TABLE relay_chain_state ADD COLUMN refill_seen TEXT");
  if (!columns.includes("paused")) db.exec("ALTER TABLE relay_chain_state ADD COLUMN paused INTEGER");
  if (!columns.includes("paused_at")) db.exec("ALTER TABLE relay_chain_state ADD COLUMN paused_at TEXT");
  if (!columns.includes("paused_by")) db.exec("ALTER TABLE relay_chain_state ADD COLUMN paused_by TEXT");
  if (!columns.includes("owner_seen")) db.exec("ALTER TABLE relay_chain_state ADD COLUMN owner_seen TEXT");
  const runColumns = db.prepare<[], { name: string }>("PRAGMA table_info(relay_runs)").all().map((c) => c.name);
  if (!runColumns.includes("review_copy")) db.exec("ALTER TABLE relay_runs ADD COLUMN review_copy TEXT");
  if (!runColumns.includes("head_ref")) db.exec("ALTER TABLE relay_runs ADD COLUMN head_ref TEXT");
  if (!runColumns.includes("base_branch")) db.exec("ALTER TABLE relay_runs ADD COLUMN base_branch TEXT");
  if (!runColumns.includes("base_commit")) db.exec("ALTER TABLE relay_runs ADD COLUMN base_commit TEXT");
}

export type NewRun = Pick<RelayRun, "chainId" | "role" | "taskId"> &
  Partial<Pick<RelayRun, "agentId" | "workspaceId" | "presetName" | "provider" | "attempt" | "reason" | "headBefore" | "headRef" | "startedAt">>;

export function createRelayState(db: PluginDatabase) {
  initRelaySchema(db);
  initOutbox(db);
  const nowIso = () => new Date().toISOString();

  function insertRun(input: NewRun): RelayRun {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO relay_runs (id, chain_id, role, task_id, agent_id, workspace_id, preset_name, provider, attempt, reason, head_before, head_ref, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.chainId,
      input.role,
      input.taskId,
      input.agentId ?? null,
      input.workspaceId ?? null,
      input.presetName ?? null,
      input.provider ?? null,
      input.attempt ?? 1,
      input.reason ?? null,
      input.headBefore ?? null,
      input.headRef ?? null,
      input.startedAt ?? nowIso(),
    );
    return getRun(id)!;
  }

  function getRun(id: string): RelayRun | undefined {
    const row = db.prepare<[string], RunRow>("SELECT * FROM relay_runs WHERE id = ?").get(id);
    return row ? fromRow(row) : undefined;
  }

  function listOpenRuns(chainId?: string): RelayRun[] {
    const rows = chainId
      ? db.prepare<[string], RunRow>("SELECT * FROM relay_runs WHERE ended_at IS NULL AND chain_id = ? ORDER BY started_at").all(chainId)
      : db.prepare<[], RunRow>("SELECT * FROM relay_runs WHERE ended_at IS NULL ORDER BY started_at").all();
    return rows.map(fromRow);
  }

  function listRunsSince(chainId: string, sinceIso: string): RelayRun[] {
    return db
      .prepare<[string, string], RunRow>("SELECT * FROM relay_runs WHERE chain_id = ? AND started_at >= ? ORDER BY started_at")
      .all(chainId, sinceIso)
      .map(fromRow);
  }

  function listRunsForTask(taskId: string): RelayRun[] {
    return db.prepare<[string], RunRow>("SELECT * FROM relay_runs WHERE task_id = ? ORDER BY started_at").all(taskId).map(fromRow);
  }

  // The relay's runs of one agent (PLG-111: is a comment's addressee a session of a closed run?).
  function listRunsOfAgent(agentId: string): RelayRun[] {
    return db.prepare<[string], RunRow>("SELECT * FROM relay_runs WHERE agent_id = ? ORDER BY started_at").all(agentId).map(fromRow);
  }

  // Closed runs whose report the next handoff has not read yet.
  function listUnhandedReports(chainId: string): RelayRun[] {
    return db
      .prepare<[string, string, string], RunRow>(
        `SELECT * FROM relay_runs WHERE chain_id = ? AND role = 'executor' AND ended_at IS NOT NULL
           AND handed_off_to IS NULL AND outcome <> 'canceled'
           -- a first attempt that failed was retried: the retry reports instead
           AND NOT (outcome = 'failed' AND attempt = 1)
           -- closed with the daemon (PLG-140, restart.ts) or its process did not start (PLG-246): no report,
           -- its continuation reports instead
           AND COALESCE(detail, '') <> ? AND COALESCE(detail, '') NOT LIKE ? || '%' ORDER BY ended_at`,
      )
      .all(chainId, CLOSED_WITH_DAEMON, SPAWN_FAILED)
      .map(fromRow);
  }

  // A handoff retry takes over the reports its failed attempt was given.
  function moveHandedOff(fromHandoffRunId: string, toHandoffRunId: string): void {
    db.prepare("UPDATE relay_runs SET handed_off_to = ? WHERE handed_off_to = ?").run(toHandoffRunId, fromHandoffRunId);
  }

  function listHandedTo(handoffRunId: string): RelayRun[] {
    return db.prepare<[string], RunRow>("SELECT * FROM relay_runs WHERE handed_off_to = ? ORDER BY ended_at").all(handoffRunId).map(fromRow);
  }

  function markHandedOff(runIds: readonly string[], handoffRunId: string): void {
    const update = db.prepare("UPDATE relay_runs SET handed_off_to = ? WHERE id = ?");
    for (const id of runIds) update.run(handoffRunId, id);
  }

  function closeRun(id: string, outcome: RunOutcome, fields: { detail?: string | null; reportCommentId?: string | null; suggestion?: string | null; endedAt?: string } = {}): void {
    db.prepare(
      `UPDATE relay_runs SET ended_at = ?, outcome = ?, detail = COALESCE(?, detail),
         report_comment_id = COALESCE(?, report_comment_id), suggestion = COALESCE(?, suggestion)
       WHERE id = ? AND ended_at IS NULL`,
    ).run(fields.endedAt ?? nowIso(), outcome, fields.detail ?? null, fields.reportCommentId ?? null, fields.suggestion ?? null, id);
  }

  function setRunAgent(id: string, fields: { agentId: string; workspaceId: string | null; provider: string | null; presetName: string | null }): void {
    db.prepare("UPDATE relay_runs SET agent_id = ?, workspace_id = ?, provider = ?, preset_name = ? WHERE id = ?").run(
      fields.agentId,
      fields.workspaceId,
      fields.provider,
      fields.presetName,
      id,
    );
  }

  // Facts from agent events: the decider reads them, the events never decide.
  function recordTurnEnded(agentId: string, outcome: TurnOutcome, error: string | null, message: string | null, at = nowIso()): void {
    db.prepare(
      `UPDATE relay_runs SET turns = turns + 1, last_turn = ?, last_turn_at = ?, last_error = ?,
         last_message = COALESCE(?, last_message)
       WHERE agent_id = ? AND ended_at IS NULL`,
    ).run(outcome, at, error, message, agentId);
  }

  // The turn-end event came without the final text: filled in from the agent timeline.
  function setLastMessage(agentId: string, text: string): void {
    db.prepare("UPDATE relay_runs SET last_message = ? WHERE agent_id = ? AND ended_at IS NULL").run(text, agentId);
  }

  // The turn facts of a run that began before the relay gave its agent a run (a ZeroSub continuation,
  // PLG-94): what the decider read from the agent itself.
  function setRunTurn(id: string, facts: { lastTurn: TurnOutcome; lastTurnAt: string | null; lastError: string | null }): void {
    db.prepare("UPDATE relay_runs SET last_turn = ?, last_turn_at = ?, last_error = ? WHERE id = ?").run(facts.lastTurn, facts.lastTurnAt, facts.lastError, id);
  }

  function setNudgeTurns(runId: string, turns: number): void {
    db.prepare("UPDATE relay_runs SET nudge_turns = ? WHERE id = ?").run(turns, runId);
  }

  function getChainState(chainId: string): ChainState {
    db.prepare("INSERT OR IGNORE INTO relay_chain_state (chain_id) VALUES (?)").run(chainId);
    const row = db
      .prepare<[string], { chain_id: string; asleep_since: string | null; first_task_id: string | null; plan_mtime_seen: number | null; last_journal: string | null; refill_seen: string | null; paused: number | null; paused_at: string | null; paused_by: string | null; owner_seen: string | null }>(
        "SELECT * FROM relay_chain_state WHERE chain_id = ?",
      )
      .get(chainId)!;
    return {
      chainId: row.chain_id,
      asleepSince: row.asleep_since,
      firstTaskId: row.first_task_id,
      planMtimeSeen: row.plan_mtime_seen,
      lastJournal: row.last_journal,
      refillSeen: row.refill_seen,
      ownerSeen: row.owner_seen ?? null,
      paused: row.paused === null || row.paused === undefined ? null : row.paused !== 0,
      pausedAt: row.paused_at ?? null,
      pausedBy: row.paused_by ?? null,
    };
  }

  function updateChainState(chainId: string, patch: Partial<Omit<ChainState, "chainId">>): void {
    getChainState(chainId);
    const columns: Record<keyof Omit<ChainState, "chainId">, string> = {
      asleepSince: "asleep_since",
      firstTaskId: "first_task_id",
      planMtimeSeen: "plan_mtime_seen",
      lastJournal: "last_journal",
      refillSeen: "refill_seen",
      ownerSeen: "owner_seen",
      paused: "paused",
      pausedAt: "paused_at",
      pausedBy: "paused_by",
    };
    for (const [key, raw] of Object.entries(patch) as [keyof typeof columns, string | number | boolean | null][]) {
      const value = typeof raw === "boolean" ? (raw ? 1 : 0) : raw;
      db.prepare(`UPDATE relay_chain_state SET ${columns[key]} = ? WHERE chain_id = ?`).run(value, chainId);
    }
  }

  function setRunBase(runId: string, branch: string, commit: string): void {
    db.prepare("UPDATE relay_runs SET base_branch = ?, base_commit = ? WHERE id = ?").run(branch, commit, runId);
  }

  function setReviewCopy(runId: string, copy: string | null): void {
    db.prepare("UPDATE relay_runs SET review_copy = ? WHERE id = ?").run(copy, runId);
  }

  // What the "reviewer changed the code" guard compares (PLG-28): set once the copy exists.
  function setRunHead(runId: string, headBefore: string | null, headRef: string | null): void {
    db.prepare("UPDATE relay_runs SET head_before = ?, head_ref = ? WHERE id = ?").run(headBefore, headRef, runId);
  }

  // Finished runs whose reviewer copy is still on disk.
  function listLeftoverReviewCopies(): RelayRun[] {
    return db.prepare<[], RunRow>("SELECT * FROM relay_runs WHERE review_copy IS NOT NULL AND ended_at IS NOT NULL").all().map(fromRow);
  }

  // One-shot actions: true the first time a key is seen, false afterwards.
  function once(key: string): boolean {
    const result = db.prepare("INSERT OR IGNORE INTO relay_once (key, created_at) VALUES (?, ?)").run(key, nowIso());
    return result.changes > 0;
  }

  function seen(key: string): boolean {
    return Boolean(db.prepare<[string], { key: string }>("SELECT key FROM relay_once WHERE key = ?").get(key));
  }

  function addEvent(event: Omit<RelayEvent, "id" | "at" | "actor" | "dryRun"> & { at?: string; actor?: string; dryRun?: boolean }): void {
    db.prepare("INSERT INTO relay_events (at, chain_id, task_id, task_key, type, text, actor, dry_run) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      event.at ?? nowIso(),
      event.chainId,
      event.taskId,
      event.taskKey,
      event.type,
      event.text,
      event.actor ?? RELAY_ACTOR,
      event.dryRun ? 1 : 0,
    );
  }

  // Newest first. `project` matches the task key prefix ("PLG" → PLG-12).
  // `before`: rows older than this one (the board feed's next page, PLG-83).
  function listEvents(
    filter: { since?: string; chainId?: string; project?: string; type?: EventType; limit?: number; before?: { at: string; id: number } } = {},
  ): RelayEvent[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.since) (where.push("at >= ?"), args.push(filter.since));
    if (filter.before) (where.push("(at < ? OR (at = ? AND id < ?))"), args.push(filter.before.at, filter.before.at, filter.before.id));
    if (filter.chainId) (where.push("chain_id = ?"), args.push(filter.chainId));
    if (filter.project) (where.push("upper(task_key) LIKE ?"), args.push(`${filter.project.toUpperCase()}-%`));
    if (filter.type) (where.push("type = ?"), args.push(filter.type));
    args.push(filter.limit ?? 200);
    type Row = { id: number; at: string; chain_id: string; task_id: string | null; task_key: string | null; type: EventType; text: string; actor: string; dry_run: number };
    return db
      .prepare<(string | number)[], Row>(`SELECT * FROM relay_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, id DESC LIMIT ?`)
      .all(...args)
      .map((row) => ({ id: row.id, at: row.at, chainId: row.chain_id, taskId: row.task_id, taskKey: row.task_key, type: row.type, text: row.text, actor: row.actor, dryRun: row.dry_run === 1 }));
  }

  // Task-key prefixes ("PLG") of the events since a time, for the board feed's project filter.
  function listEventProjects(since: string): string[] {
    return db
      .prepare<[string], { prefix: string }>(
        "SELECT DISTINCT upper(substr(task_key, 1, instr(task_key, '-') - 1)) AS prefix FROM relay_events WHERE at >= ? AND instr(task_key, '-') > 1 ORDER BY prefix",
      )
      .all(since)
      .map((row) => row.prefix);
  }

  function putResume(row: Omit<ResumeRow, "createdAt"> & { createdAt?: string }): void {
    db.prepare(
      `INSERT INTO relay_resume (task_id, reason, workspace_id, report_comment_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET reason = excluded.reason, workspace_id = excluded.workspace_id,
         report_comment_id = excluded.report_comment_id, note = excluded.note, created_at = excluded.created_at`,
    ).run(row.taskId, row.reason, row.workspaceId, row.reportCommentId, row.note, row.createdAt ?? nowIso());
  }

  function listResumes(): ResumeRow[] {
    return db
      .prepare<[], { task_id: string; reason: string; workspace_id: string | null; report_comment_id: string | null; note: string | null; created_at: string }>(
        "SELECT * FROM relay_resume ORDER BY created_at",
      )
      .all()
      .map((row) => ({
        taskId: row.task_id,
        reason: row.reason,
        workspaceId: row.workspace_id,
        reportCommentId: row.report_comment_id,
        note: row.note,
        createdAt: row.created_at,
      }));
  }

  function takeResume(taskId: string): void {
    db.prepare("DELETE FROM relay_resume WHERE task_id = ?").run(taskId);
  }

  function putWait(row: Omit<WaitRow, "setAt"> & { setAt?: string }): void {
    db.prepare(
      `INSERT INTO relay_waits (task_id, until, reason, set_at, set_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET until = excluded.until, reason = excluded.reason, set_at = excluded.set_at, set_by = excluded.set_by`,
    ).run(row.taskId, row.until, row.reason, row.setAt ?? nowIso(), row.setBy);
  }

  function listWaits(): WaitRow[] {
    return db
      .prepare<[], { task_id: string; until: string; reason: string | null; set_at: string; set_by: string }>("SELECT * FROM relay_waits ORDER BY until")
      .all()
      .map((row) => ({ taskId: row.task_id, until: row.until, reason: row.reason, setAt: row.set_at, setBy: row.set_by }));
  }

  function getWait(taskId: string): WaitRow | null {
    return listWaits().find((w) => w.taskId === taskId) ?? null;
  }

  function takeWait(taskId: string): boolean {
    return db.prepare("DELETE FROM relay_waits WHERE task_id = ?").run(taskId).changes > 0;
  }

  return {
    insertRun,
    setReviewCopy,
    setRunBase,
    setRunHead,
    listLeftoverReviewCopies,
    getRun,
    listOpenRuns,
    listRunsSince,
    listRunsForTask,
    listRunsOfAgent,
    listUnhandedReports,
    markHandedOff,
    moveHandedOff,
    listHandedTo,
    closeRun,
    setRunAgent,
    recordTurnEnded,
    setNudgeTurns,
    setLastMessage,
    setRunTurn,
    getChainState,
    updateChainState,
    once,
    seen,
    addEvent,
    listEvents,
    listEventProjects,
    putResume,
    listResumes,
    takeResume,
    putWait,
    listWaits,
    getWait,
    takeWait,
  };
}

export type RelayState = ReturnType<typeof createRelayState>;
