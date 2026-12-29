// Fork: pure helpers of the «Ждёт PLG-N» mark (PLG-157, client/block-mark.tsx).

export interface BlockMarks {
  // Open blockers of each waiting task: key and status (null — the blocker was deleted).
  byTask: ReadonlyMap<string, readonly { key: string; status: string | null }[]>;
}

const isWaiting = (task: { id: string; status: string }, marks: BlockMarks) =>
  task.status !== "done" && task.status !== "canceled" && (marks.byTask.get(task.id)?.length ?? 0) > 0;

/** «Ждёт PLG-5, PLG-6» for a task with open blockers; null otherwise. */
export function blockText(task: { id: string; status: string }, marks: BlockMarks): string | null {
  if (!isWaiting(task, marks)) return null;
  return `Ждёт ${marks.byTask.get(task.id)!.map((b) => b.key).join(", ")}`;
}

/** Blocked Todo tasks go to the bottom of their column; the rest keep their order. */
export function sinkBlocked<T extends { id: string; status: string }>(tasks: readonly T[], marks: BlockMarks): T[] {
  const blocked = (t: T) => t.status === "todo" && isWaiting(t, marks);
  return [...tasks.filter((t) => !blocked(t)), ...tasks.filter(blocked)];
}
