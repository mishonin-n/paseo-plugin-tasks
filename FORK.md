# Fork notes

This fork (NikMishon/paseo-plugin-tasks) adds provider-quota fallback to presets on branch
`feat/quota-fallback`, on top of upstream `anh-chu/paseo-plugin-tasks` `main`. The installed
Paseo plugin tracks that branch.

## What the fork adds

- `server/provider-quota.ts`, `server/zerosub-usage.ts`: quota rules and ZeroSub account usage.
- Fork tests live in their own files (`test/quota-fallback.test.ts`, `test/provider-quota.test.ts`,
  `test/zerosub-usage.test.ts`, `test/zerosub-crosscheck.test.ts`, `test/fork-schema.test.ts`); upstream test files stay untouched.
- Preset fields `fallbackPresetIds`, `quotaSourceId` (store, contract, CLI `--fallback`,
  `--quota-source`, Manage → Presets).
- Permission modes for custom providers come from the provider's own mode list.

## Relay (PLG-2, branch `feat/relay`)

The relay (design: `design/README.md`) lives in its own files: `server/relay/*`, tests in
`test/relay-*.test.ts`. It is off unless `$PASEO_HOME/plugin-data/tasks/relay.json` exists.
Its tables (`relay_runs`, `relay_chain_state`, `relay_once`, `relay_resume`, and the event feed
`relay_events`, the owner-message queue `relay_outbox` in `server/relay/outbox.ts`) are created with `CREATE TABLE IF NOT EXISTS` by `server/relay/state.ts`, outside
`MIGRATIONS` and `FORK_COLUMNS`; a column added later to an own table gets its own `ALTER TABLE`
there. Every relay launch takes its preset from `server/relay/choose.ts` (`choosePreset`), the
one place to change when presets become per role with provider by quota (design §19a). It also
remembers a provider's "usage limit" refusal for 30 minutes and sends fresh launches to another
provider's preset meanwhile (`server/relay/provider-limit.ts`, PLG-36). A provider switched off in relay.json
`providers` (PLG-266, design §4.1) is out there for good (`withDisabledProviders`), and every relay `delegate` gets
`forkSkipProviders` so its quota fallback does not swap one in; tests `test/relay-providers.test.ts`, «PLG-266» in
`test/relay-flow.test.ts`. A waiting permission request is
named in the feed and the notice — tool and command or path, 200 characters (`server/relay/permission.ts`, PLG-141). A refusal is no failure of
the task (PLG-80): with no preset of another provider the launch waits (`hold`), and ZeroSub's free
accounts (`zerosubRoom` in `server/zerosub-usage.ts`: the candidates of ZeroSub's own `chooseAccount`,
paid API keys with its `paidApiFallback`) decide whether a refused provider is tried again at once or
is out before any refusal, in the relay and in `delegate`'s quota fallback (`choosePresetByQuota` with
`readZerosubRoomOf`; design §19a, `design/adr/0001-zerosub-picks-the-account.md`).
`test/zerosub-crosscheck.test.ts` compares `zerosubRoom` with the installed ZeroSub's routing (skipped without it).
Quota snapshot (PLG-81, `design/adr/0002-quota-snapshot-from-zerosub.md`): `server/relay/quota.ts` builds
it from ZeroSub's files (accounts, windows, marks, and `api-spend.json` — the API keys' spend and credit,
written by the owner's ZeroSub fork `mishonin-n/zerosub`) and Paseo's usage list for the providers outside
ZeroSub (GLM); the relay writes it to `quota.json` on every pass, `paseo-tasks relay quota [--json|--line]`
prints it. A launch on a paid key names what is left of its credit (`roomNames`). Tests: `test/relay-quota.test.ts`.
When the executor removed its worktree after the report (merged and `git worktree remove`), the
reviewer's copy is cut from the repository the worktree belonged to, at the report's commits or the
worktree's branch (`server/relay/review-source.ts`, PLG-68); a workspace whose folder is not on disk
is not taken as the card's live workspace, and a launch that failed for a missing folder retries the
same reviewer preset, not the next provider.
relay.json `version: 2` is one board for every project (`server/relay/config.ts` reads it into one chain,
`server/relay/board.ts` resolves the projects on each pass); `version: 1` chains are still read.
A session ZeroSub carries on in a new agent (PLG-94, design §19g) is the same work: the agent's label
`zerosub.continued-from` (`server/relay/continuation.ts`) gives it a run of its own and a place on the card,
so no retry starts into its folder; `relay.json` `projectLimits` keeps one agent at a time in a project
(`decide.ts`, the queue). Tests: `test/relay-continuation.test.ts`, «PLG-94» in `test/relay-flow.test.ts`.
A reviewer's continuation is the same check (PLG-95): its own reviewer run takes over the copy and the head
it guards, no retry starts beside it; a reviewer stopped on its account's limit keeps its agent and copy
`CONTINUATION_WAIT_MS` for ZeroSub, and a copy a live continuation works in is never cleaned as left over
(`index.ts` reads live agents first). A continuation of an agent of the card the relay did not start (by hand,
the Telegram bridge) is work on the task and is attached to the card (`attachContinuation`). Tests: «PLG-95».
The product, the lead of an epic, the director and the handoff are carried on the same way (PLG-136): the
continuation gets a run of the same role and `reason` (`product:…`, `lead:…`, `urgent:…`, `handoff:plan;owner=…`),
no retry starts beside it, its answer is the role's; their agents stopped on a limit wait
`CONTINUATION_WAIT_MS`, and the handoff's retry after a limit waits for the next pass. A product's turn on
several questions goes on while any of them is open (its first task may be closed); a continuation at work
whose turn is closed still holds the project's product; one attached to the card before the pass is its
run's, not an agent started by hand (no executor's slot, counted once in `maxAgents`).
Tests: `test/relay-continuation-roles.test.ts`, «PLG-136» in `test/relay-flow.test.ts`.
A task In Progress whose sessions are all closed or in error (their ZeroSub continuations too), with no
open run (PLG-110, design §19h, `server/relay/orphan.ts`), goes back to Todo as a continuation (resume
reason `orphan`): the queue carries it on in its workspace when a provider has room; the sessions still in
error are archived. In Progress comes with its comments in the snapshot for this. Tests:
`test/relay-orphan.test.ts`, «PLG-110» in `test/relay-flow.test.ts`.
Idle sessions of earlier executor runs (closed, a later executor run after them) do not keep such a task
(PLG-140, PRO-83). A run opened before the relay started whose agent is already gone on the relay's first pass
after its start was closed with the daemon (the Paseo app started again; design §19h1, `server/relay/restart.ts`): the executor's task
goes back to Todo as a continuation in the same pass (resume reason `restart`), a reviewer's check runs
again; the run is no work (`wasNoWork`: not counted against `runsPerTaskPerDay`, no «twice failed», no report
for the handoff). The start time and the agents of open runs alive on the first pass come from `startRelay` into the
snapshot (`relayStartedAt`, `aliveAtRelayStart`): an agent alive then and gone later closed while the relay
ran (a reload of the plugin restarts the relay, not the agents) — the old «закрыта без отчёта». Tests:
`test/relay-restart.test.ts`, «PLG-140» in `test/relay-flow.test.ts`.
«Closed with the daemon» is read before the last turn the relay saw (PLG-246, FVP-39, design §19h2): the
relay stops with the daemon and may miss the turn's end, so a canceled turn (a --notify interrupt) or a failure
seen before the stop is no owner's stop and no failed run. A turn failed «Failed to spawn … process» /
«Process launcher helper …» without a restart is no work either (`restart.ts` `isSpawnError`, `SPAWN_FAILED`):
Todo as a continuation in the same pass (resume reason `spawn`), not counted (`wasNoWork` → `isCutOff`), the
session archived; past `SPAWN_FAILURES_PER_DAY` (2) a day — a failure as any. A task kept by the owner's stop
with all its sessions gone longer than 30 minutes gets one `error` line in the feed for the duty (`orphan.ts`
`OWNER_STOP_STALE_MINUTES`), without a return. Tests: `test/relay-restart.test.ts`, «PLG-246» in
`test/relay-flow.test.ts`.
A notified comment wakes only an agent the relay runs (PLG-111, design §19i, `server/relay/comment-route.ts`):
`startRelay` wraps `domain.createComment` (installed before `watchDomain`, upstream `deliverCommentToLatestAgent`
is not edited). When the agent upstream would wake is a session of a closed relay run, the comment goes to the
agent of the task's open run, or nowhere (a `note` in the feed). A task whose executor stopped with «Ждёт»
(run detail `ждёт другую задачу`) goes to the queue as a continuation (resume reason `waiting`) once unblocked.
Tests: `test/relay-comment-route.test.ts`, «PLG-111» in `test/relay-flow.test.ts`.
The answer to a question goes to the agent that asked (PLG-235): `paseo-tasks comment --notify --to-agent <id>`
(one marked line in `cli-runner.ts` passes `toAgentId`; the Telegram plugin gives the session that sent the owner the
message). In the same wrapper: the asker alive (there, not archived, not closed) takes the place of upstream's
addressee — the author of the latest agent comment — and the PLG-111 rule above applies to it (a session of a closed
relay run: the open run's agent or nobody); gone — a `note` and the comment goes as before, to one agent. Without the
relay the flag is ignored. Tests: «PLG-235» in `test/relay-comment-route.test.ts` and `test/relay-flow.test.ts`.
Such a comment to an executor at work interrupts its turn (`canceled`) and starts the next one (PLG-227): a canceled
turn closes the run «ход остановлен владельцем» (`OWNER_STOPPED` in `orphan.ts`) only when the agent is not at work again
and the canceled turn is at least `CANCEL_SETTLE_MS` (2 s) old; otherwise the run, its slot and its retry on a failure stay.
Tests: «PLG-227» in `test/relay-decide.test.ts` and `test/relay-flow.test.ts`.
ZeroSub carries a session stopped on its account's limit on in the same agent too — a new turn 1–3 s after the
failure (PLG-212, design §19g): an executor's failed turn closes its run (`failed`, Todo with a retry) only when the agent
is not at work again and the failed turn is at least `FAILED_TURN_SETTLE_MS` (15 s, `continuation.ts`) old; meanwhile the
run, its slot and the task In Progress stay, and the relay looks again right after the wait (`wakeAt` in `index.ts`).
Tests: «PLG-212» in `test/relay-decide.test.ts` and `test/relay-flow.test.ts`.
The same for every other role (PLG-234): the reviewer, the product, the urgent product and the director, the lead and
the handoff keep their run (the check's place, the role's turn) while their agent is at work again after a failed turn, and
wait `FAILED_TURN_SETTLE_MS` before the failure ends it — no retry beside the carried-on turn (two checks of one task).
One call for all, `turnFailure` in `decide.ts`. Tests: «PLG-234» in `test/relay-continuation.test.ts`,
`test/relay-continuation-roles.test.ts` and `test/relay-flow.test.ts`.
A message in a watched Telegram chat (PLG-24, design §19k): the Telegram plugin only writes the comment
(«**Слушатель Telegram: новый ответ в @chat**», with --notify) and starts nobody. An On Hold task in the chain without
`question`, `owner`, `approve` and without an open run goes to Todo on such a comment written after it went On Hold
(`chatIncoming` in `server/relay/ladder.ts`, the ladder section of `decide.ts`; a `status` row «KEY: ответ в
Telegram-чате @chat — задача в Todo.»). The owner's answers keep going through the handoff (§10.3).
Tests: «PLG-24» in `test/relay-ladder.test.ts`.
A comment nobody got on a task no live chain carries (PLG-24 review, design §19l, `server/relay/unanswered.ts`): a `user`
comment written with --notify through the CLI or MCP (delivery awaited) that no agent got (notifiedCount 0), on an open
task the relay does not carry now (no or broken relay.json, the board off, dry-run, paused, the project out of the board),
gets the fork column `tasks.unanswered_comment_id` and shows in Needs you as attention `comment` («Комментарий без
адресата»), with a feed `note` that says why. The mark needs no clearing: `UNANSWERED_COMMENT_SQL`
(`server/fork/unanswered.ts`) stops matching once a newer comment exists (any, system ones too) or the task is
Done/Canceled. Tests: `test/relay-unanswered.test.ts`.
The silence nudge skips the sessions of closed relay runs too (PLG-112, design §19j, `server/relay/nudge-route.ts`):
`startRelay` wraps `store.tasks.listStoppableTasks` (upstream `sweepStoppedTasks` sees only the card's other threads)
and `getTaskNudgedAt` (a card with only such sessions: upstream's «no agent could be nudged», then Stopped).
Tests: `test/relay-nudge-route.test.ts`, «PLG-112» in `test/relay-flow.test.ts`.
Lists of questions (PLG-49, design §19e): `server/relay/ladder.ts` reads the answers of the
director and the product; a «Вопрос:» wakes the product of the task's project (run role `product`,
preset `presets.product`); notifications go by channel through relay.json `notify`.
Urgent from below (PLG-57, design §19f): «Срочно:» + urgent wakes the product of the task's project at once
(`launchUrgent`), its «К директору: срочно» wakes the director (run role `director`, preset `presets.director`,
folder `directorDirectory`); the relay has no Telegram channel any more — only the director writes to the owner.
An acceptance wakes the director at once (PLG-300, owner 01.01.2027, design §19f.1): the reviewer's verdict
«приёмка владельца», an epic plan In Review for approval, the lead's «Вопрос: директору — приёмка эпика» + question
in an epic start the director like an urgent case (`launchApprove`, run role `director`, reason
`approve:PREFIX:taskId:review:<run>|plan:<since>|epic:<comment>`), one launch per case (`onceKey`), the fallback
after a failure, two failures — an error in the feed; no second director while one of the relay's is at work.
Tests: `test/relay-approve.test.ts`, «PLG-300» in `test/relay-flow.test.ts`.
The lead of an epic (PLG-85, design §16.1): an epic in Todo, or one the relay handed a step
(«Эстафета: план одобрен» / «правки к плану»), gets the product of its project as its lead — run role
`product`, reason `lead:PREFIX:taskId:plan|slice` (`server/relay/ladder.ts`), action `launchLead`; the answer to the
lead's «Вопрос:» (+ question) asked during its turn on the step starts the step anew (`leadQuestion`).
An epic In Progress with no open sub-task, no lead and no agent at work for 30 minutes (PLG-154) gets the
relay's «план одобрен» hand-over and a slicing lead when its plan is approved, else one `decision`; the snapshot
carries `parentId` and the description of an epic In Progress for it.
The owner's zone does not hold an epic's plan (PLG-153, owner 28.12, design §16.2): the director's «да» approves it
(`planDecision` returns `ownerItems`, the hand-over names them); a Todo sub-task with the line «Зона владельца: п. N —
…» in its description (`ownerZoneHeldLine` in `server/relay/prompts.ts`, `ownerZoneHold` in `ladder.ts`) is off the
queue and todoMin until the owner's «да» in it, with one `decision` to the director; the snapshot carries the
description of a Todo sub-task and its comments when the line is there.
Pause, resume and status live in `server/relay/control.ts` (pause state in `relay_chain_state`,
relay.json `paused` is only the default). It watches task changes by wrapping methods of the `domain` object at start-up
(`watchDomain`), so `server/domain.ts` is not edited.

**Merge points in upstream files** (keep them when merging upstream):

- `index.server.ts`: `import { startRelay } from "./server/relay";`, the `startRelay(...)` call
  right before the bridge starts, and `relay.stop();` in the cleanup. Each line is marked
  `// fork: relay (FORK.md)`.

- `server/cli-runner.ts`: `import { runRelayCli } from "./fork/cli";` and one dispatch line
  `if (cmd0 === "relay") return runRelayCli(..., (name) => getFlag(parsed, name) ?? (parsed.booleans.has(name) ? "" : undefined))`
  right after `twoWord` (a bare switch such as `--line` reads as ""; PLG-81) — the `relay quota` command and the
  `paseo-tasks relay pause|resume|status` commands and the event feed `relay event` (agents write
  `duty`/`improve`/`note` rows: the factory engineer, PLG-26) / `relay events` (read, `--since 24h`),
  `relay preset --task KEY` (the executor preset of the task's project, for the Telegram bridge's wake, PLG-39)
  (`server/fork/cli.ts`). Marked `// fork: relay (FORK.md)`.

- `client/screen.tsx`: `import { RelayControl } from "./relay-control";` and
  `<RelayControl theme={theme} compact={compact} />` first in the right group of the top toolbar —
  the relay badge with the state and agents at work, and on the badge itself two icons (PLG-190): pause / play
  and a gear that opens relay.json in the system's default editor (`openRelayConfig` in `server/relay/control.ts`:
  the plugin-data symlink resolved, `xdg-open` / `open` / `start`; test `test/relay-open-config.test.ts`);
  `onOpenTask={setSelectedTaskKey}` lets the event feed open a task. Marked `// fork: relay (FORK.md)`. Its RPCs
  (`tasks.relay_status`, `tasks.relay_set_paused`, `tasks.relay_events`, `tasks.relay_open_config`) are in `shared/relay-contract.ts` and registered by
  `startRelay`, so `index.server.ts` gets no new line.
  Pressing the badge opens the event feed (PLG-83): `client/relay-feed.tsx` (window), `client/relay-feed-logic.ts`
  (pure helpers), `server/relay/feed.ts` (pages of `state.listEvents` — the rows of `paseo-tasks relay events`),
  tests `test/relay-feed.test.ts`.

- `server/domain.ts` `delegate`: the last argument of `choosePresetByQuota(...)` — the relay's
  `forkSkipProviders` (relay.json `providers` switched off, PLG-266): delegate's own quota fallback does not swap
  in a preset of a provider the relay does not take. Marked `// fork: relay providers off (PLG-266, FORK.md)`.
- `server/domain.ts` `delegate` (one line + import): `forkTaskWorkspace(...)` from `server/fork/workspace.ts`
  picks the workspace — a directory asked by the relay (`forkWorkspaceDirectory`: the reviewer's own copy,
  `server/fork/review-copy.ts`, design §14.1), else the card's live workspace; null → upstream creates one.
- `server/domain.ts` `delegate`: one workspace per task card. Before `paseo.workspaces.create`
  it takes the task's live workspace (`liveTaskWorkspace` from `server/fork/workspace.ts`:
  the newest non-archived workspace of the task's threads) and starts the agent there; only
  without one it creates a workspace as upstream does. Marked `// fork: one workspace per card
  (FORK.md)` on the import and the call. Upstream PR candidate. The relay starts every agent
  through `delegate`, so it has no copy of the agent-creation code.

## Archive of closed tasks and their workspaces (PLG-159, branch `feat/archive`)

relay.json `archive` (design §17, §17.1; no section — off, `mode` `dry-run` by default, `live`, `off`): a timer of its
own (`startArchive`, started by `startRelay`, every `intervalMinutes`, 15) takes a Done/Canceled task untouched longer
than `afterDays`, archives its agents and every workspace of it (threads, relay runs, child agents from `agent_parents`)
and hides it with the fork column `tasks.archived_at`; workspaces of no task go after `untrackedAfterDays`, local ones
only. A worktree goes only with its branch in a base (`relay_runs.base_branch`, the task's «База:» line,
`projectBases[<prefix>]`, `baseBranches`, `origin/HEAD`; never one matching `notBases`, e.g. a stand's `integration/dev-*`,
PLG-290, §17.3) and nothing uncommitted or untracked — Paseo removes its folder on archive; `paseo.workspaces.archive` is never forced.
Kept: waits (`task_blocks`, `relay_resume`, `relay_waits`, `waiting`), open relay runs, the chain's home, an epic with
open sub-tasks, a sub-task while its epic is on the board (the task only: its workspaces go by the same checks,
PLG-290), a workspace with a live agent or another task's agent, one
another task still needs. A kept workspace gets one comment «Архив: не архивировано: …». Each pass writes
`archive-plan.json` beside relay.json; `paseo-tasks relay archive [--now] [--json]` prints it. `archiveTaskWorkspace` is
the shared step, `archiveTaskNow` (one task, now) is what «влить и закрыть» calls (PLG-161). Code: `server/fork/archive.ts`, `server/fork/archived.ts` (the filter and
`list --archived`); tests `test/fork-archive.test.ts`.

**Merge points in upstream files**, each marked `// fork: archive (FORK.md)`:

- `server/schema.ts`: `tasks.archived_at` in `FORK_COLUMNS`.
- `server/store.ts`: the import of `./fork/archived`; `clauses.push(ARCHIVED_HIDDEN_SQL)` in `listTasksPage` after the
  `idea` clause.
- `server/cli-runner.ts`: the import; `ARCHIVED_BOOLEAN_FLAGS` added to the boolean flags; `${ARCHIVED_HELP}` after
  `${BLOCKS_HELP}`; one dispatch line `if (isArchivedListCommand(...)) return runArchivedListCli(...)` after the blocks line.
- `server/bridge.ts`: the import; `...ARCHIVED_MCP_LIST_PROPERTIES` in the `tasks_list` schema;
  `argv.push(...archivedMcpArgs(name, args))` after the ideas line.


At once on closing (PLG-319, design §17.4): between passes the archive timer looks every
`onCloseCheckSeconds` (30) at Done/Canceled tasks closed within `afterDays` and not settled
(`relay_once` `archive-now:<task>:<updated_at>`) — `archiveClosedNow`, the same `archiveTaskWorkspace`
checks; an agent at work, the relay's open run or a wait the pass respects — tried again (SQL only); the task stays in Done for the pass to
hide. Kept workspaces go to `archive-closed-now.json`, shown by `relay archive` («Сразу при закрытии»,
`--json` `closedNow`). `untrackedKeepDirs` now also keeps a task's workspace in those folders.
Tests: «PLG-319» in `test/fork-archive.test.ts`.

## «Влить и закрыть» (PLG-161, branch `feat/merge-close`)

A task with the label `code` (relay.json `merge.label`) and one worktree of its own (its executors' relay runs and
threads, not reviewers' copies) gets the card «Влить и закрыть» (`client/merge-close.tsx`, RPCs
`tasks.merge_close_check` / `tasks.merge_close` in `shared/merge-contract.ts`, registered by `startRelay`) and the command
`paseo-tasks relay merge --task KEY [--check] [--no-wait] [--json]` (design §17.2). It merges the branch locally into the
base — the task's «База:» line, the relay's record (`relay_runs.base_branch`), the executor preset's base, else
`merge.repos["<repo folder>"].base`; never a guess — with no force and no push: the base into the branch first when the
base moved (a conflict is aborted), the tests on that state in the task's worktree (`merge.repos[…].tests`, else
`npm test` of a package.json with a test script; `testTimeoutMinutes`, 30), then a merge commit into the base — in the
base's own worktree when it is checked out (it must be clean), else `merge-tree` + `commit-tree` + `update-ref <new> <old>`.
Then Done and the archive of the task's workspaces and agents at once through the archive's shared step
(`archiveTaskNow` in `server/fork/archive.ts`); the task stays in Done until the archive pass hides it after `afterDays`.
A conflict or red tests: the branch as it was (`reset --keep` after the base taken in), a comment with the reason and the
output's tail, Todo + `rework` and a relay continuation in the same workspace (resume reason `merge`). Nothing is done
(and nothing changes) without the label, with uncommitted work, an agent at work in the workspace, an open relay run, or
an unknown base. One merge at a time in the plugin's process; `merge.author` names the merge commit's author when the
repository has no `user.name`. Code: `server/fork/merge-close.ts`; tests `test/fork-merge-close.test.ts`.

**Merge points in upstream files**, each marked `// fork: merge and close (FORK.md)`:

- `client/detail-view.tsx`: the import of `./merge-close`; `<MergeCloseCard taskId={task.id} theme={theme} />` right
  before the «Delegate to Agent» card.

## Unanswered comment in Needs you (PLG-24)

**Merge points in upstream files**, each marked `// fork: unanswered comment (FORK.md)`:

- `server/schema.ts`: `tasks.unanswered_comment_id` in `FORK_COLUMNS`.
- `server/store.ts`: the import of `./fork/unanswered`; `WHEN ${UNANSWERED_COMMENT_SQL} THEN 'comment'` last in
  `TASK_ATTENTION_COLUMN`; `OR ${UNANSWERED_COMMENT_SQL}` last in the `needsYou` filter of `listTasks`.
- `shared/contract.ts` and `server/types.ts`: `"comment"` in the task's `attention`.
- `client/screen.tsx`: the Needs you group `{ key: "comment", … label: "Комментарий без адресата" }` after «Stopped».

## Task base branch (PLG-89, branch `feat/task-base`)

A standalone `База: integration/android` line in a task description overrides the executor
preset's base. Omit it to keep preset behavior. The value may be backtick-quoted; fenced code,
comments and parent epics are not configuration. One declaration only, short branch name without
`origin/` or `refs/`. With a `new-worktree` executor preset the task worktree is branched from it;
with a preset that works in the project's shared folder (PLG-102) the executor is launched there as
without the line, told to branch off the base itself (`git switch -c <task branch> <ref>`), and the
base's commit at launch is recorded as the start the reviewer diffs from.

`server/fork/task-base.ts` validates branch names and resolves local heads first (unless the local
head is only behind the cached origin ref — then origin; no fetch for that check), then cached
origin refs; uncached origin branches are checked and fetched by exact ref. Missing/invalid bases
stop before any workspace, agent or run is created. The refusal goes up the ladder (PLG-102): the
relay's own comment «Вопрос: продакту KEY — исполнитель … не запущен: <причина>…», the `question`
label and On Hold, plus an error feed event; the next pass wakes the product of the project with it
(`isQuestionComment` in `ladder.ts` counts the relay's system comments that start with «Вопрос:»).
The product fixes the line and answers «Продакт: …» → Todo. No provider retry is consumed. `act.ts` passes the explicit worktree source through
`forkTaskWorkspace`'s existing merge point, leaving `server/domain.ts` untouched. Existing task
workspaces are retained for retries and reworks. Executor and reviewer prompts name the base.
At launch the relay records the commit the task worktree was created at (`worktreeStart`: the oldest
entry of its HEAD reflog; own columns `relay_runs.base_branch`/`base_commit`). It is read from the
worktree because Paseo fetches an origin base while creating it. The reviewer is told to run
`git diff <commit>...HEAD` / `git log <commit>..HEAD` with that commit, so base refs that lag or move
while the task is in work do not matter (review rounds 2 and 3). The point moves forward only when
the reviewed work contains a newer point of the base (merged or rebased onto it). A run without a
record falls back to the ref `resolveTaskBase` picks at review time; then a missing base, and always
a malformed line, is named in the prompt instead of a diff command.
Without a declaration the reviewer gets the executor preset's base when that preset is known.

Regression: `test/relay-task-base.test.ts` exercises relay actions, real SQLite task cards and
`domain.delegate` with an SDK double that creates real git worktrees. It checks integration
base, remote fetch, defaults, continuation, reviewer copy/diff (including executor → reviewer with
a local base lagging origin or diverging during the work: the reviewer's own commands show only the
task's change), a base gone by review time, invalid bases and the error feed.

## Wait until a time (PLG-35, branch `feat/waiting-until`)

A task waits in Todo with `waiting` until a moment (design §15a): `paseo-tasks update KEY --wait-until <time>
[--reason "…"]`, `--no-wait`; MCP `tasks_update` `waitUntil`/`waitReason`. The time is a row of the relay's own
table `relay_waits` (`server/relay/state.ts`); the decider takes `waiting` off when it is due, with a comment and a
feed line, and carries on an executor that stopped to wait (resume reason `wait-until`). Code:
`server/fork/wait-until.ts`, `shared/wait-time.ts`, the board's mark `client/wait-mark.tsx` (RPC `tasks.relay_waits`
in `shared/relay-contract.ts`); tests `test/fork-wait-until.test.ts` and the PLG-35 cases in `test/relay-decide.test.ts`,
`test/relay-flow.test.ts`.

**Merge points in upstream files**, each marked `// fork: wait until (FORK.md)`:

- `server/cli-runner.ts`: the import of `./fork/wait-until`; `WAIT_BOOLEAN_FLAGS` added to the boolean flags;
  `${WAIT_HELP}` in the help after `${IDEAS_HELP}`; one dispatch line `if (isWaitCommand(...)) return runWaitCli(...)`
  right after the ideas line.
- `server/bridge.ts`: the import; `...WAIT_MCP_UPDATE_PROPERTIES` in `tasks_update`'s properties;
  `argv.push(...waitMcpArgs(name, args))` after the ideas line.
- `client/screen.tsx`: the import of `./wait-mark`; `useWaitMarks()` after `useEpicBoard`; `<WaitLine>` after
  `<EpicLine>` on board cards and in list rows.

## Waits for other tasks (PLG-157, branch `feat/task-blocks`)

A task waits for other tasks (design §15, §20 п. 30–36): `paseo-tasks block KEY --by KEY [--by …] --reason "…"`,
`unblock KEY [--by KEY]`, `blocks KEY`; MCP `tasks_block`, `tasks_unblock`, `tasks_blocks`. The field blocked-by is the
fork's own table `task_blocks`, created with `CREATE TABLE IF NOT EXISTS` by `server/fork/deps.ts` (outside `MIGRATIONS`
and `FORK_COLUMNS`). `watchBlocks` (installed by `startRelay`, before the relay's own `watchDomain`, whether relay.json
exists or not) settles the rows after every `updateTask`/`boardMove`/`deleteTask`/`moveTaskToProject`/`createTask`, and
the relay pass settles them again: blocker Done → row closed, the last one → `waiting` off and «Дождалась …»; Canceled
or deleted → `waiting` → `rethink`; a blocker gets the waiting task's priority, up the chain. The decider reads open
rows in `isBlocked` (`TaskView.blocks`, `server/relay/snapshot.ts`) and puts a task whose wait ended into the
continuations' group of the queue. How a wait ended is read over the whole wait (`lastEpisode`, `episodeOutcome`): a
blocker canceled or deleted on the way keeps it a rethink though the others end Done. `waiting` is shared with the wait
until a time (PLG-35, `relay_waits`): the end of one keeps the label while the other is on (`pendingTimeWait` in
deps.ts, the open-row check in `wait-until.ts` `--no-wait` and in the decider's time branch). Board: `client/block-mark.tsx`, `client/block-logic.ts` (RPC `tasks.blocks`,
`shared/blocks-contract.ts`, registered by `startRelay`). Tests: `test/fork-deps.test.ts` and the PLG-157 cases in
`test/relay-decide.test.ts`, `test/relay-flow.test.ts`.

An owner wait is not passed on silently (PLG-264, skills ahq-owner-zones / ahq-product / ahq-director 31.12): a
blocker with label `owner`, `approve` or `question` or status On Hold — itself or down its open rows
(`ownerWaitThrough`) — is still taken by `block`, but its output, JSON (`ownerWaits`) and the comment «Ждёт KEY» get
«KEY ждёт владельца или решения (метка …) — ожидание перейдёт на ЖДУЩУЮ [через …]». The settle says the same in the
waiting tasks when such a label or On Hold appears later; column `owner_note` of `task_blocks` (added by
`ensureBlocksTable` with `ALTER TABLE` when missing) remembers what a row was warned of, so it is said once per wait
and reason. `blocks KEY` shows each blocker's status, labels and the owner wait through it.

**Merge points in upstream files**, each marked `// fork: task blocks (FORK.md)`:

- `server/cli-runner.ts`: the import of `./fork/deps`; `${BLOCKS_HELP}` in the help after `${WAIT_HELP}`; one dispatch
  line `if (isBlocksCommand(cmd0)) return runBlocksCli(...)` right after the wait line.
- `server/bridge.ts`: the import; `...BLOCKS_MCP_TOOLS` at the end of `MCP_TOOLS`; two lines after the wait line in
  `executeMcpToolCall` (`blocksMcpArgv`, and a run of the CLI for a blocks tool).
- `client/screen.tsx`: the import of `./block-mark`; `useBlockMarks()` after `useWaitMarks()`; `sinkBlocked(tasks, …)`
  inside `pinEpics(…)` in `tasksByStatus` (and `blockMarks` in its deps); `<BlockLine>` after `<WaitLine>` on board
  cards and in list rows.

## Leases of shared resources (PLG-199, branch `feat/relay-leases`)

The lease layer is the factory's command `agent-lease` (PLG-197, factory `board/scripts/agent-lease.py`; epic PLG-169):
pueue is the queue, SQLite `~/.local/state/agent-leases/leases.db` (`AGENT_LEASE_DB` — another path) the holder, the term
and the journal. The plugin only reads that base (`server/fork/leases.ts`, opened read-only for each look) and releases
leases through the same command (`agent-lease release --id N` as the lease's own holder: `PASEO_AGENT_ID` of the agent,
`PASEO_TASK_KEY` of its task; `AGENT_LEASE_BIN`, else `~/.local/bin/agent-lease`, else PATH). Under vitest there is no
base unless `AGENT_LEASE_DB` is set, so the plugin's tests never read the machine's.

- «Устройства и браузеры»: `relayStatus` carries `devices` (resource, type and noun, holders — task, agent, role, how long
  is left —, the queue in pueue's order; null — no base) for `paseo-tasks relay status [--json]`, the relay's window
  (`DevicesSection` at the top of `client/relay-feed.tsx`) and the task — board cards and list rows (`LeaseLine`), the
  open task (`TaskLeasesCard`); `client/lease-mark.tsx`, pure helpers `client/lease-logic.ts`.
- Events of type `lease` in the feed: `startLeaseWatch` (started by `startRelay`, a look every 30 s and on every
  `agent.closed`/`agent.archived`) copies the base's journal (`events`: queued, waiting, taken, renewed, released,
  expired, revoked, cancelled, lost) from where it last read (own table `relay_lease_feed`; the first look starts at the
  journal's end, a base made anew is read from its start).
- A task whose agent waits for a resource in the queue is not silent: `guardLeaseWait` wraps
  `store.tasks.listStoppableTasks` (over the PLG-112 guard): the task is left out of upstream's silence sweep (no nudge,
  no Stopped; a Stopped one is cleared), gets `tasks.quiet_reason = 'lease-wait'` (cleared when the wait ends) and one
  feed row «KEY: ждёт телефон <ресурс> (держит KEY2), место N — …» per lease. The snapshot carries `quietReason`, and the
  decider does not close such an executor as stuck.
- `agent.closed` / `agent.archived` release the agent's open leases at once (held and queued), with a feed row; the
  watch's look releases those of agents found closed or archived later (the event missed while the daemon was down);
  an agent the daemon does not know keeps its leases (their term ends them).

Tests: `test/fork-leases.test.ts` (with the installed `agent-lease` when there is one, its pueue replaced by `true`), the
PLG-199 case in `test/relay-decide.test.ts`.

**Merge points in upstream files**, each marked `// fork: leases (FORK.md)`:

- `server/schema.ts`: `tasks.quiet_reason` in `FORK_COLUMNS`.
- `client/screen.tsx`: the import of `./lease-mark`; `useDevices()` after `useBlockMarks()`; `<LeaseLine>` after
  `<BlockLine>` on board cards and in list rows.
- `client/detail-view.tsx`: the import of `./lease-mark`; `<TaskLeasesCard>` after `<MergeCloseCard>`.

## Epics and subtasks on the board (PLG-25, branch `feat/epic-board`)

Subtasks show on the board in their own status columns with their epic (key and title,
press opens the epic); the toolbar toggle «Скрыть подзадачи» hides them and is remembered.
An epic (label `epic`) has a mark, stands at the top of its column and shows the progress of
its subtasks: «3/7 готово · 1 в работе · 1 на проверке · 1 ждёт владельца» (waits for the
owner = label `approve`, `owner` or `question`; canceled subtasks are not counted). Needs you
is unchanged. Code: `client/epic-board.tsx` (hook `useEpicBoard`, `EpicMark`, `EpicLine`,
`SubtasksToggle`), pure helpers `client/epic-logic.ts`, tests `test/epic-board.test.ts`.
Upstream PR candidate.

**Merge points in upstream files**, each marked `// fork: epic board (FORK.md)`:

- `shared/settings.ts`: setting `hideSubtasksOnBoard` (default `false`).
- `client/screen.tsx`: the imports of `./epic-board` and `./epic-logic`; `hideSubtasks` /
  `setHideSubtasks` before `tasksQuery`, `hideSubtasks` in its query key, and
  `parentTaskId: null` sent only when subtasks are hidden (upstream always sends it);
  `useEpicBoard` before `tasksByStatus`, which goes through `pinEpics`; `<SubtasksToggle>`
  after the sort menu; `<EpicMark>` after the key and `<EpicLine>` after the title on board
  cards, `<EpicLine>` after the title in list rows.

## Proposals (ideas) from the CLI and MCP (PLG-109, branch `feat/idea-commands`)

An agent's `propose` makes a task with `idea = 1`; upstream keeps it off `list`, search and the relay,
and only the composer pill accepts or dismisses it. The fork gives agents (the product of a project)
the same actions: `paseo-tasks list --ideas` (with `--project`, `--search`, `--status`, `--limit`),
`paseo-tasks update KEY --accept [--status S] [--priority P]` (the card becomes a task in its own
status; on a task that is not a proposal — error `not_an_idea`, nothing changes) and
`paseo-tasks update KEY --dismiss --reason "…"` (Canceled, comment «Proposal dismissed: …»). Accept and
dismiss go through upstream `updateTask` with `idea: false`, so the system comments «Idea accepted /
dismissed by …» are upstream's. MCP: `tasks_list.ideas`, `tasks_update.accept|dismiss|reason`.
Code: `server/fork/ideas.ts`, tests `test/fork-ideas.test.ts`. Upstream PR candidate.

**Merge points in upstream files**, each marked `// fork: ideas (FORK.md)`:

- `server/cli-runner.ts`: the import of `./fork/ideas`; `IDEAS_BOOLEAN_FLAGS` added to `booleanFlagNames`
  in `parseArgv`; one dispatch line `if (isIdeasCommand(...)) return await runIdeasCli(...)` right after
  the relay line. `${IDEAS_HELP}` closes the command list of `HELP_TEXT` (inside the template, no marker).
- `server/bridge.ts`: the import; `...IDEAS_MCP_LIST_PROPERTIES` in the `tasks_list` schema,
  `...IDEAS_MCP_UPDATE_PROPERTIES` in the `tasks_update` schema; `argv.push(...ideasMcpArgs(name, args))`
  before the `switch` in `executeMcpToolCall`.

## Turn marks (PLG-109)

A subtask's agent that ends a turn with no comment and no status change is reported to the lead once,
and again only after it has reported since (upstream «stopped without reporting»). Upstream compared
ISO `created_at` with millisecond precision, so a comment made in the same millisecond as the turn
start or the stop notice counted on both sides: a report just before the next turn counted as a report
inside it, and the quiet turn after it was never reported. Upstream's own test «reports a quiet worker
once until it reports again» failed this way on a fast machine. The fork orders by ULID instead: the
turn start is a ULID from the store's monotonic `createUlid` (the generator of comment ids), the last
stop notice is its comment id, and «reported since» is `comments.id >= mark`. A mark stored as an ISO
time (rows from before, a delegated agent's dispatch time) becomes the lowest ULID of its millisecond
(`markLowerBound`), the old meaning. Code: `server/fork/turn-mark.ts`, tests `test/fork-turn-mark.test.ts`
(time frozen, every step in one millisecond). Upstream PR candidate.

**Merge points in upstream files**, each marked `// fork: turn marks (FORK.md)`:

- `server/domain.ts`: `createUlid` in the `./store` import; `startedAt = createUlid()` in the
  `agent.turn_started` hook of `registerLifecycleHooks`.
- `server/store.ts`: the import of `./fork/turn-mark`; `lastSilentStopAt` returns the notice's `id`
  (ordered by `id`); `agentReportedSince` compares `id >= markLowerBound(since)`.

## Whole CLI output into a pipe (PLG-23, branch `fix/cli-pipe-truncation`)

The generated `bin/paseo-tasks` (`buildCliWrapperScript` in `server/bridge.ts`) used to end with
`process.exit(code)` right after `process.stdout.write(...)`. Into a pipe Node writes stdout
asynchronously, so `exit()` dropped everything past the first 64 KB the pipe took (`relay events --json`,
`show --json`, `list --json` came truncated and unparseable). The script now sets `process.exitCode`
and lets Node flush stdout before exiting. The early-error `process.exit(1)` calls stay: they print one
short line. Test: `test/fork-cli-pipe.test.ts` (300 KB into a slow pipe, exit code kept).
A fix in an upstream file by exception — upstream has the same bug; upstream PR candidate.

**Merge points in upstream files**, each marked `// fork: pipe output (FORK.md)`:

- `server/bridge.ts` `buildCliWrapperScript`: the two lines `process.exitCode = …` at the end of the
  `try` and in its `catch`.

## Tests under load (PLG-219, branch `fix/tests-under-load`)

The owner's PC runs the tests beside other agents (load 26–45 on 24 cores). The fork's `vitest.config.ts` (a fork
file; upstream has no vitest config) raises the limits of a test and a hook from 5 s to 30 s: with a real SQLite
store on ZFS and real git repositories a test runs 10–25 times slower there, and upstream's `delete.test.ts`
«deletes at most 200 a call» hit 5 s. The rest of vitest's defaults stay. Races are waited out on a signal, not a
time: `RelayHandle.settled()` (`server/relay/index.ts`) resolves when the pass running now is done and starts none,
for a test that lets a timer start a pass; the merge runner's test waits for its `runTests` call; the lease tests
read the devices at the fake base's own clock (`readDevices(path, base.nowMs)`). Upstream test files stay untouched.

## Label filter across projects (PLG-263, branch `fix/plg-263-label-all-projects`)

Labels belong to a project, so one name is one label in each project. Upstream's `list --label <name>` took
the first label with the name, and without `--project` listed only that project's tasks (`list --label owner`
showed DST's and none of FVP's, SRC's, PLG's). Now a name stands for every label with it among the projects in
scope: with `--project` that project's label, as before; without it, every project's. MCP `tasks_list` had no
label filter; it gets `label` (one name). Code: `server/fork/label-filter.ts`; test `test/fork-label-filter.test.ts`.
A fix in an upstream file by exception — upstream has the same bug; upstream PR candidate.

**Merge points in upstream files**, each marked `// fork: label filter (FORK.md)`:

- `server/cli-runner.ts`: the import of `./fork/label-filter`; in `list`, the names go through `labelIdsByName`
  instead of `matches[0]`.
- `server/bridge.ts`: the import; `...LABEL_MCP_LIST_PROPERTIES` in `tasks_list`'s properties;
  `argv.push(...labelMcpArgs(name, args))` beside the other fork arguments.

## Schema rule

Never add fork columns to `MIGRATIONS` in `server/schema.ts`: its versions are positions in
upstream's list, so a fork entry would take the version of upstream's next migration and that
migration would be skipped on installed databases. Add them to `FORK_COLUMNS` instead (applied
idempotently after migrations).

## Pulling upstream

```bash
git fetch upstream
git checkout feat/quota-fallback
git merge upstream/main          # resolve conflicts, keep both sides
npm ci && npx tsc --noEmit
ELECTRON_RUN_AS_NODE=1 /opt/Paseo/Paseo.bin node_modules/vitest/vitest.mjs run   # node:sqlite needs Node >= 22
git push
/mnt/d/Source/factory/board/scripts/plugin-backup.sh tasks <KEY>   # data copy, see below
paseo plugin update tasks --ref feat/quota-fallback
```

Before every `paseo plugin update|install|remove` take the data copy with
`/mnt/d/Source/factory/board/scripts/plugin-backup.sh tasks <KEY>` only (PLG-142): it skips
`review-copies`, snapshots `tasks.db` with `sqlite3 .backup` and keeps the last three copies in
`$PASEO_HOME/plugin-data-backups/tasks/`. Hand copies (`cp -a plugin-data/tasks …`) are never cleaned
up and filled the system disk. Details — factory `README.md`, «Выкладка плагина».

Merging (not rebasing) keeps the pushed branch history, so no force-push is needed.
`main` of the fork stays equal to upstream `main`.
