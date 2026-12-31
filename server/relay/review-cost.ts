// Which tasks a scarce reviewer checks (PLG-231, director 30.12, design/README.md §19a). Codex's
// weekly quota runs out in a day and a half when it takes the first checks that come: relay.json
// `costlyReview` keeps its presets (`only`) for the tasks where a missed remark costs more — the
// owner's acceptance and what reaches users (a release, public pages, prices), the relay's and the
// plugins' code (project PLG), priority high and urgent. Every other task goes straight to the rest
// of the reviewers list; the launch says in the feed why.
import { z } from "zod";
import { TASK_PRIORITIES } from "../../shared/constants";
import type { TaskView } from "./model";

export const costlyReviewSchema = z
  .object({
    // Review presets kept for costly tasks; an ordinary task's list goes without them.
    only: z.array(z.string().min(1)).min(1),
    // Project prefixes whose every task is costly (PLG: the relay's and the plugins' code).
    projects: z.array(z.string().min(1)).default([]),
    priorities: z.array(z.enum(TASK_PRIORITIES)).default([]),
    // Labels that make a task costly (approve: the owner accepts the result).
    labels: z.array(z.string().min(1)).default([]),
    // Patterns (JavaScript regex, case-insensitive, Unicode) looked for in the title and in the
    // «Готово, когда» section of the description (the whole description when it has no such section).
    text: z.array(z.string().min(1)).default([]),
  })
  .superRefine((rule, ctx) => {
    for (const source of rule.text) {
      try {
        new RegExp(source, "iu");
      } catch (error) {
        ctx.addIssue({ code: "custom", path: ["text"], message: `costlyReview.text: bad pattern ${JSON.stringify(source)}: ${(error as Error).message}` });
      }
    }
  })
  .nullable()
  .default(null);

export type CostlyReview = NonNullable<z.infer<typeof costlyReviewSchema>>;

const DONE_WHEN = /^(#{1,6})\s*Готово,?\s+когда(?!\p{L})/iu;

/** The «Готово, когда» section of a description (up to the next heading of its level or higher); null without one. */
export function doneWhenSection(description: string): string | null {
  const lines = description.split(/\r?\n/);
  const start = lines.findIndex((line) => DONE_WHEN.test(line.trim()));
  if (start < 0) return null;
  const level = DONE_WHEN.exec(lines[start]!.trim())![1]!.length;
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const heading = /^(#{1,6})\s/.exec(line.trim());
    if (heading && heading[1]!.length <= level) break;
    out.push(line);
  }
  return out.join("\n");
}

const quote = (text: string) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 40 ? `${one.slice(0, 40)}…` : one;
};

/**
 * Why the task is costly by the rule — the first reason found, for the feed — or null: an ordinary
 * task. Needs the task's description for the text patterns (the snapshot gives it to In Review tasks).
 */
export function costlyReason(task: Pick<TaskView, "prefix" | "priority" | "labels" | "title" | "description">, rule: CostlyReview): string | null {
  const prefix = task.prefix.toUpperCase();
  if (rule.projects.some((p) => p.trim().toUpperCase() === prefix)) return `проект ${prefix}`;
  if (rule.priorities.includes(task.priority)) return `приоритет ${task.priority}`;
  const label = rule.labels.find((l) => task.labels.includes(l));
  if (label) return `метка ${label}`;
  const description = task.description ?? "";
  const section = doneWhenSection(description);
  const places: Array<[string, string]> = [["в заголовке", task.title], [section === null ? "в описании" : "в «Готово, когда»", section ?? description]];
  for (const source of rule.text) {
    const pattern = new RegExp(source, "iu");
    for (const [where, text] of places) {
      const found = pattern.exec(text);
      if (found) {
        // The whole word the pattern starts or ends in: «выложи» → «выложить».
        let end = found.index + found[0].length;
        while (end < text.length && /\p{L}/u.test(text[end]!)) end += 1;
        return `${where} «${quote(text.slice(found.index, end))}»`;
      }
    }
  }
  return null;
}
