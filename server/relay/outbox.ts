// Notifications of the relay (design §19d; lists of questions, PLG-49). Each channel has its route
// (relay.json `notify`, config.ts notifyRoute): decisions go to the next step of the ladder — the
// director's inbox — and automation trouble too. The relay never writes to the owner itself (PLG-57):
// urgent goes up the ladder by launches (product, then director), not by a notice. A batched route
// (the old Telegram one) sends at most one message per 15 minutes (several become one numbered
// message) and a daily digest of trouble; an unbatched route (an inbox file) sends each notice at
// once. Either way at most one decision per task until someone up the ladder answers in it.
// Everything else is only the feed. A command exit code 3 means "queued, will be sent".
import type { PluginDatabase } from "../sqlite";

export const NOTIFY_QUEUED = 3;
const BATCH_MS = 15 * 60_000;
const DIGEST_EVERY_MS = 24 * 3600_000;

export type Channel = "decision" | "digest";

// Decisions about a state someone made by hand after the earlier notice are not held by it: the
// hand was the answer. PLG-154: the director moved an epic In Progress on the owner's word instead of
// answering the plan's notice, and the epic stands — that notice must reach him.
const UNHELD_DECISIONS = [/^notify:epic-idle:/];

interface Row {
  key: string;
  chain_id: string;
  task_key: string;
  // "urgent" — rows left from before PLG-57; they go to the decision route (the director's inbox).
  channel: Channel | "urgent";
  text: string;
  hold_minutes: number | null;
  created_at: string;
  seen_at: string;
  sent_at: string | null;
  status: string | null;
}

export function initOutbox(db: PluginDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_outbox (
      key TEXT PRIMARY KEY,
      chain_id TEXT NOT NULL,
      task_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      text TEXT NOT NULL,
      hold_minutes INTEGER,
      created_at TEXT NOT NULL,
      seen_at TEXT NOT NULL,
      sent_at TEXT,
      status TEXT
    );
    CREATE INDEX IF NOT EXISTS relay_outbox_pending ON relay_outbox (status, channel);
  `);
}

export function putNotice(db: PluginDatabase, notice: { key: string; chainId: string; taskKey: string; channel: Channel; text: string; holdMinutes?: number | null }, now: number): boolean {
  const at = new Date(now).toISOString();
  const inserted = db
    .prepare("INSERT OR IGNORE INTO relay_outbox (key, chain_id, task_key, channel, text, hold_minutes, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(notice.key, notice.chainId, notice.taskKey, notice.channel, notice.text, notice.holdMinutes ?? null, at, at);
  if (inserted.changes === 0) db.prepare("UPDATE relay_outbox SET seen_at = ? WHERE key = ? AND status IS NULL").run(at, notice.key);
  return inserted.changes > 0;
}

export interface FlushDeps {
  db: PluginDatabase;
  chainId: string;
  now: number;
  // When the decider's pass that just put its notices ran (its `now`). A held entry (a hanging permission)
  // counts only while the decider still emits it: one this pass did not put again is gone — the request was
  // answered (PLG-151: DST-66 answered at 23:03 went to the director at 23:11 within the old 20-minute grace).
  passAt: number;
  send: (taskKey: string, text: string, channel: Channel) => Promise<"sent" | "queued">;
  // Is the channel's route batched (15-minute batches, daily digest)? Default: yes.
  batched?: (channel: Channel) => boolean;
  // Did the owner, the director or the product answer in this task after `since`?
  ownerAnsweredSince: (taskKey: string, since: string) => boolean;
  event: (text: string, taskKey: string | null, type: "notify" | "error") => void;
}

// Sends what is due; returns when it should be called again (ms epoch) or null.
export async function flushOutbox(deps: FlushDeps): Promise<number | null> {
  const { db, chainId, now } = deps;
  const iso = (ms: number) => new Date(ms).toISOString();
  const mark = (keys: string[], status: string) => {
    const stmt = db.prepare("UPDATE relay_outbox SET status = ?, sent_at = ? WHERE key = ?");
    for (const key of keys) stmt.run(status, iso(now), key);
  };
  const lastSent = (channel: Channel): number | null => {
    const row = db.prepare<[string, string], { at: string | null }>("SELECT max(sent_at) AS at FROM relay_outbox WHERE chain_id = ? AND channel = ? AND status = 'sent'").get(chainId, channel);
    return row?.at ? Date.parse(row.at) : null;
  };
  const pending = (channel: Channel | "urgent") =>
    db.prepare<[string, string], Row>("SELECT * FROM relay_outbox WHERE chain_id = ? AND channel = ? AND status IS NULL ORDER BY created_at").all(chainId, channel);
  let next: number | null = null;
  const later = (at: number) => {
    next = next === null ? at : Math.min(next, at);
  };

  // ── Decisions ──
  const decisions: Row[] = [];
  for (const row of pending("decision")) {
    const prior = db
      .prepare<[string, string], { at: string | null }>("SELECT max(sent_at) AS at FROM relay_outbox WHERE task_key = ? AND channel = 'decision' AND status = 'sent' AND key <> ?")
      .get(row.task_key, row.key);
    if (prior?.at && !UNHELD_DECISIONS.some((re) => re.test(row.key)) && !deps.ownerAnsweredSince(row.task_key, prior.at)) {
      mark([row.key], "held");
      deps.event(`Не отправлено: на прошлое сообщение по ${row.task_key} ещё не ответили.`, row.task_key, "notify");
      continue;
    }
    decisions.push(row);
  }
  const batched = (channel: Channel) => deps.batched?.(channel) ?? true;
  // One notice at a time (unbatched route); false — stop, retry later.
  const sendEach = async (rows: Row[], channel: Channel, what: string): Promise<boolean> => {
    for (const row of rows) {
      try {
        const result = await deps.send(row.task_key, row.text, channel);
        mark([row.key], "sent");
        deps.event(`${what}${result === "queued" ? " (в очереди)" : ""}: ${row.text}`, row.task_key, "notify");
      } catch (error) {
        deps.event(`${what} не ушло, повтор на следующей сверке: ${(error as Error).message}`, row.task_key, "error");
        later(now + 5 * 60_000);
        return false;
      }
    }
    return true;
  };

  if (decisions.length > 0 && !batched("decision")) {
    await sendEach(decisions, "decision", "Решение — во входящие");
  } else if (decisions.length > 0) {
    const last = lastSent("decision");
    if (last !== null && now - last < BATCH_MS) later(last + BATCH_MS);
    else {
      const text = decisions.length === 1
        ? decisions[0]!.text
        : `Нужны решения (${decisions.length}):\n${decisions.map((d, i) => `${i + 1}) ${d.text}`).join("\n")}\n\nОтвечайте, начиная с ключа задачи, например «${decisions[0]!.task_key}: да».`;
      try {
        const result = await deps.send(decisions[0]!.task_key, text, "decision");
        mark(decisions.map((d) => d.key), "sent");
        deps.event(`Решение отправлено${result === "queued" ? " (в очереди Telegram)" : ""}: ${decisions.length === 1 ? decisions[0]!.text : `${decisions.length} решения одним сообщением`}`, decisions.length === 1 ? decisions[0]!.task_key : null, "notify");
      } catch (error) {
        deps.event(`Сообщение о решении не ушло, повтор на следующей сверке: ${(error as Error).message}`, null, "error");
        later(now + 5 * 60_000);
      }
    }
  }

  // ── Daily digest of automation trouble ──
  const due: Row[] = [];
  for (const row of pending("digest")) {
    if (row.hold_minutes) {
      if (Date.parse(row.seen_at) < deps.passAt) {
        mark([row.key], "gone");
        continue;
      }
      const ripe = Date.parse(row.created_at) + row.hold_minutes * 60_000;
      if (now < ripe) {
        later(ripe);
        continue;
      }
    }
    due.push(row);
  }
  if (due.length > 0 && !batched("digest")) {
    await sendEach(due, "digest", "Сбой — во входящие");
  } else if (due.length > 0) {
    const last = lastSent("digest");
    const oldest = Date.parse(due[0]!.created_at);
    const at = Math.max(last === null ? 0 : last + DIGEST_EVERY_MS, oldest + BATCH_MS);
    if (now < at) later(at);
    else {
      const text = `Сводка сбоев автоматики (агенты продолжают сами, ответ не нужен):\n${due.map((d, i) => `${i + 1}) ${d.text}`).join("\n")}`;
      try {
        await deps.send(due[0]!.task_key, text, "digest");
        mark(due.map((d) => d.key), "sent");
        deps.event(`Сводка сбоев отправлена: ${due.length}.`, null, "notify");
      } catch (error) {
        deps.event(`Сводка сбоев не ушла, повтор позже: ${(error as Error).message}`, null, "error");
        later(now + 30 * 60_000);
      }
    }
  }

  // ── Urgent rows from before PLG-57: to the director's inbox, never to the owner ──
  await sendEach(pending("urgent"), "decision", "Срочное — во входящие директора");
  return next;
}
