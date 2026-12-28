// Fork: a task that waits until a time shows it on its card (PLG-35, FORK.md): «Ждёт до 10.01.2027 09:00».
// The times come from the relay's table relay_waits through tasks.relay_waits.
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import React from "react";
import { Text, View } from "react-native";
import { relayWaitsRpc } from "../shared/relay-contract";
import { formatWaitTime } from "../shared/wait-time";

export interface WaitMarks {
  // Each time in the zone of its task's relay chain (two chains may have two zones).
  byTask: ReadonlyMap<string, { until: string; reason: string | null; timeZone: string }>;
}

const EMPTY: WaitMarks = { byTask: new Map() };

export function useWaitMarks(): WaitMarks {
  const getWaits = useRpc(relayWaitsRpc);
  const query = useQuery({
    queryKey: ["tasks", "relayWaits"],
    queryFn: async () => {
      const result = await getWaits({});
      return { byTask: new Map(result.waits.map((w) => [w.taskId, { until: w.until, reason: w.reason, timeZone: w.timeZone }])) } satisfies WaitMarks;
    },
    refetchInterval: 30_000,
  });
  return query.data ?? EMPTY;
}

export function WaitLine({ task, waits, theme }: { task: { id: string; status: string }; waits: WaitMarks; theme: PluginTheme }) {
  const wait = waits.byTask.get(task.id);
  if (!wait || task.status === "done" || task.status === "canceled") return null;
  const text = `Ждёт до ${formatWaitTime(wait.until, wait.timeZone)}`;
  return (
    <View accessibilityLabel={wait.reason ? `${text}: ${wait.reason}` : text} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="Hourglass" size={11} color={theme.colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {text}
      </Text>
    </View>
  );
}
