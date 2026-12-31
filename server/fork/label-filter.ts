// Fork: `list --label <name>` across projects (PLG-263).
//
// Labels belong to a project, so one name is one label per project. Upstream's `list` took the first
// label with the name, and without `--project` it listed only that project's tasks. Here a name stands
// for every label with it among the projects in scope: with `--project` that project's label, without —
// every project's. Upstream has the same bug; upstream PR candidate.
// MCP `tasks_list` had no label filter at all; it gets `label` (one name; a plain string, so every
// client's schema reader takes it).

import type { Label } from "../../shared/contract";

// The label ids of `names` among `labels` (case-insensitive). Several names are any of them, as upstream's
// filter does. `missing` is the first name no label has.
export function labelIdsByName(
  labels: Iterable<Label>,
  names: readonly string[],
): { ok: true; labelIds: string[] } | { ok: false; missing: string } {
  const all = [...labels];
  const labelIds: string[] = [];
  for (const name of names) {
    const wanted = name.toLowerCase();
    const matches = all.filter((label) => label.name.toLowerCase() === wanted);
    if (matches.length === 0) return { ok: false, missing: name };
    for (const label of matches) if (!labelIds.includes(label.id)) labelIds.push(label.id);
  }
  return { ok: true, labelIds };
}

// --- MCP (server/bridge.ts) ---

export const LABEL_MCP_LIST_PROPERTIES = {
  label: {
    type: "string",
    description:
      "Label name. Without project: tasks of every project that has a label with this name",
  },
} as const;

export function labelMcpArgs(tool: string, args: Record<string, unknown>): string[] {
  if (tool !== "tasks_list" || typeof args.label !== "string" || !args.label) return [];
  return ["--label", args.label];
}
