// Fork: a task that waits for other tasks shows it on its card and stands at the bottom of Todo
// (PLG-157, design §15, FORK.md): «Ждёт PLG-5, PLG-6». The rows come from server/fork/deps.ts
// `task_blocks` through tasks.blocks.
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import React from "react";
import { Text, View } from "react-native";
import { taskBlocksRpc } from "../shared/blocks-contract";
import { blockText, type BlockMarks } from "./block-logic";

export { sinkBlocked, type BlockMarks } from "./block-logic";

const EMPTY: BlockMarks = { byTask: new Map() };

export function useBlockMarks(): BlockMarks {
  const getBlocks = useRpc(taskBlocksRpc);
  const query = useQuery({
    queryKey: ["tasks", "blocks"],
    queryFn: async () => {
      const result = await getBlocks({});
      return { byTask: new Map(result.blocks.map((b) => [b.taskId, b.blockers])) } satisfies BlockMarks;
    },
    refetchInterval: 30_000,
  });
  return query.data ?? EMPTY;
}

export function BlockLine({ task, blocks, theme }: { task: { id: string; status: string }; blocks: BlockMarks; theme: PluginTheme }) {
  const text = blockText(task, blocks);
  if (!text) return null;
  return (
    <View accessibilityLabel={text} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="Link" size={11} color={theme.colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {text}
      </Text>
    </View>
  );
}
