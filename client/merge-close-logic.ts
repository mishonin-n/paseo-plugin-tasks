// Fork: the line of the «Влить и закрыть» card (PLG-161, client/merge-close.tsx) — pure, for tests.
import type { MergeCloseState } from "../shared/merge-contract";

export function mergeCloseLine(state: MergeCloseState): string {
  if (state.state === "running") return `Идёт: ${state.step ?? "…"}. Итог придёт комментарием.`;
  if (state.state === "unavailable") return `Нельзя: ${state.reason ?? "?"}`;
  if (state.merged) return `Ветка ${state.branch} уже в ${state.base}: задача в Done, рабочее место и worktree — в архив.`;
  return `Ветка ${state.branch} → ${state.base} (локально, без push), затем тесты: ${state.tests}. Зелёные — Done и архив рабочего места; конфликт или красные — задача обратно исполнителю.`;
}
