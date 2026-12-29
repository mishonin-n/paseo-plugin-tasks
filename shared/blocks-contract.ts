// Fork: tasks that wait for other tasks (PLG-157, design §15): the board shows «Ждёт PLG-5» on the
// card and keeps it at the bottom of Todo. Rows of server/fork/deps.ts `task_blocks`; works without the relay.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const taskBlocksRpc = defineRpc({
  name: "tasks.blocks",
  input: z.object({}).strict(),
  output: z.object({
    blocks: z.array(
      z.object({
        taskId: z.string(),
        // Open blockers: key and status (null — the blocker was deleted).
        blockers: z.array(z.object({ key: z.string(), status: z.string().nullable() })),
      }),
    ),
  }),
});
