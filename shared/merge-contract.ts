// Fork: «влить и закрыть» in the card (PLG-161, design §17.2): a task with the label `code` and a worktree —
// its branch merged locally into the base, the project's tests, Done, the workspace and worktree archived.
// Code: server/fork/merge-close.ts; the card: client/merge-close.tsx.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const mergeCloseStateSchema = z.object({
  // The card shows only for a task with the label (relay.json `merge.label`, `code`).
  visible: z.boolean(),
  // ready — the button works; unavailable — `reason` says why; running — a merge of this task is on.
  state: z.enum(["ready", "unavailable", "running"]),
  reason: z.string().nullable(),
  branch: z.string().nullable(),
  base: z.string().nullable(),
  tests: z.string().nullable(),
  // The branch is in the base already: the button only closes and archives.
  merged: z.boolean(),
  // While running: the step («слияние с базой», «тесты», «архив»).
  step: z.string().nullable(),
  // The last merge of this task since the plugin started: its result in one line.
  last: z.string().nullable(),
});

export type MergeCloseState = z.infer<typeof mergeCloseStateSchema>;

export const mergeCloseCheckRpc = defineRpc({
  name: "tasks.merge_close_check",
  input: z.object({ taskId: z.string() }).strict(),
  output: mergeCloseStateSchema,
});

export const mergeCloseRpc = defineRpc({
  name: "tasks.merge_close",
  input: z.object({ taskId: z.string() }).strict(),
  // started — the merge runs, its result comes as a comment in the task; otherwise `error` says why not.
  output: z.object({ started: z.boolean(), error: z.string().nullable() }),
});
