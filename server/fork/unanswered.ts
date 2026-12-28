// A comment nobody got (PLG-24, design/README.md §19l).
//
// A script writes a comment with --notify (the Telegram plugin: the owner's answer by a bot button, a message in a
// watched chat) and no live agent takes it (notifiedCount 0), on a task the relay does not carry: relay.json is
// missing or broken, the board is off, on pause, or the task's project is out of the relay. Before PLG-24 the
// Telegram plugin moved such a task to In Review itself; now the plugin only writes the comment and the task shows in
// Needs you («Комментарий без адресата») until anything newer happens on it — any later comment, system ones
// included (a status or label change, a dispatch, an agent's reply, the owner's own comment), or Done/Canceled.
//
// The mark is the id of that comment in the fork column `tasks.unanswered_comment_id` (FORK_COLUMNS), so nothing
// has to clear it: the SQL below stops matching as soon as a newer comment exists.

/** SQL over the task row `t`: true while the task's unanswered comment is still its latest one. */
export const UNANSWERED_COMMENT_SQL = `(
  t.unanswered_comment_id IS NOT NULL
  AND t.status NOT IN ('done', 'canceled')
  AND NOT EXISTS (
    SELECT 1 FROM comments uc
    WHERE uc.task_id = t.id AND uc.id > t.unanswered_comment_id
  )
)`;

export const UNANSWERED_ATTENTION = "comment" as const;
