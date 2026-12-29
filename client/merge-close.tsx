// Fork: «Влить и закрыть» in the card (PLG-161, design §17.2, FORK.md). Shown for a task with the label
// `code`: its branch merged locally into the base, the project's tests, Done, the workspace and worktree
// archived. The work is server/fork/merge-close.ts (RPCs in shared/merge-contract.ts); the result comes
// as a comment in the task.
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { mergeCloseCheckRpc, mergeCloseRpc } from "../shared/merge-contract";
import { mergeCloseLine } from "./merge-close-logic";

export function MergeCloseCard({ taskId, theme }: { taskId: string; theme: PluginTheme }) {
  const check = useRpc(mergeCloseCheckRpc);
  const merge = useRpc(mergeCloseRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const query = useQuery({
    queryKey: ["tasks", "merge-close", taskId],
    queryFn: () => check({ taskId }),
    refetchInterval: (q) => (q.state.data?.state === "running" ? 3_000 : 15_000),
  });
  const state = query.data;
  if (!state?.visible) return null;
  const ready = state.state === "ready";

  async function press() {
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    setStarting(true);
    try {
      const result = await merge({ taskId });
      if (!result.started) toast.error(`Не начато: ${result.error ?? "?"}`);
    } catch (error) {
      toast.error(`Не начато: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setStarting(false);
      void queryClient.invalidateQueries({ queryKey: ["tasks", "merge-close", taskId] });
    }
  }

  return (
    <View style={{ padding: 12, borderRadius: 10, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="GitMerge" size={14} color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>Влить и закрыть</Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{mergeCloseLine(state)}</Text>
      {state.last && state.state !== "running" ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Последний раз: {state.last}</Text> : null}
      {ready ? (
        <Pressable
          accessibilityRole="button"
          disabled={starting}
          onPress={() => void press()}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 8, borderRadius: 8, backgroundColor: theme.colors.accent, opacity: starting ? 0.6 : 1 }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "700" }}>
            {starting ? "Начинаю…" : confirming ? `Точно: ${state.merged ? "закрыть" : `влить в ${state.base}`}?` : state.merged ? "Закрыть и в архив" : "Влить и закрыть"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
