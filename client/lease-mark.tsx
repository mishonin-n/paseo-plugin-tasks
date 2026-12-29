// Fork: leases of shared resources on the board (PLG-199, FORK.md «Leases of shared resources»):
// the task's card says what its agent holds and how long is left, or what it waits for in the queue;
// the relay's window (relay-feed.tsx) has the section «Устройства и браузеры». The devices come with
// `tasks.relay_status` (the badge's own query, refreshed every 5 s).
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import React from "react";
import { Pressable, Text, View } from "react-native";
import { relayStatusRpc, type Device } from "../shared/relay-contract";
import { holderText, leftText, sortDevices, taskLeaseLines } from "./lease-logic";

export function useDevices(): Device[] | null {
  const getStatus = useRpc(relayStatusRpc);
  const query = useQuery({ queryKey: ["tasks", "relayStatus"], queryFn: () => getStatus({}), refetchInterval: 5000 });
  return query.data?.devices ?? null;
}

export function LeaseLine({ task, devices, theme }: { task: { key: string; status: string }; devices: Device[] | null; theme: PluginTheme }) {
  if (!devices || task.status === "done" || task.status === "canceled") return null;
  const lines = taskLeaseLines(devices, task.key);
  if (lines.length === 0) return null;
  return (
    <View style={{ gap: 2 }}>
      {lines.map((line) => (
        <View key={line.text} accessibilityLabel={line.text} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name={line.waiting ? "Hourglass" : "Smartphone"} size={11} color={line.waiting ? theme.colors.statusWarning : theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {line.text}
          </Text>
        </View>
      ))}
    </View>
  );
}

function KeyLink({ taskKey, theme, onOpenTask }: { taskKey: string; theme: PluginTheme; onOpenTask?: (key: string) => void }) {
  if (!onOpenTask || !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(taskKey)) return null;
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={`Открыть ${taskKey}`} onPress={() => onOpenTask(taskKey)} hitSlop={6}>
      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600", textDecorationLine: "underline" }}>{taskKey}</Text>
    </Pressable>
  );
}

/** «Устройства и браузеры»: resource → who holds it (task and agent), how long is left, the queue. */
export function DevicesSection({ devices, theme, onOpenTask }: { devices: Device[] | null; theme: PluginTheme; onOpenTask?: (key: string) => void }) {
  if (devices === null) return null;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 } as const;
  return (
    <View style={{ gap: 4, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "700" }}>Устройства и браузеры</Text>
      {devices.length === 0 ? <Text style={muted}>Ресурсов нет (agent-lease setup)</Text> : null}
      {sortDevices(devices).map((d) => (
        <View key={d.resource} style={{ gap: 2 }}>
          <View style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>{d.resource}</Text>
            <Text style={muted}>{d.noun}</Text>
            {d.holders.length === 0 && d.queue.length === 0 ? <Text style={muted}>· свободен</Text> : null}
          </View>
          {d.holders.map((h) => (
            <View key={h.leaseId} style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap", paddingLeft: 10 }}>
              <Text style={muted}>держит</Text>
              <KeyLink taskKey={h.holderKey} theme={theme} onOpenTask={onOpenTask} />
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{holderText(h)}</Text>
              <Text style={muted}>· осталось {leftText(h.leftSec)}</Text>
            </View>
          ))}
          {d.queue.map((q) => (
            <View key={q.leaseId} style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap", paddingLeft: 10 }}>
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>ждёт {q.position}.</Text>
              <KeyLink taskKey={q.holderKey} theme={theme} onOpenTask={onOpenTask} />
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{holderText(q)}</Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

/** The open task (detail view): what its agents hold and how long is left, what they wait for. Nothing — no lines. */
export function TaskLeasesCard({ task, theme }: { task: { key: string; status: string }; theme: PluginTheme }) {
  const devices = useDevices();
  if (!devices || taskLeaseLines(devices, task.key).length === 0) return null;
  return (
    <View style={{ padding: 12, borderRadius: 10, gap: 6, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "700" }}>Устройства и браузеры</Text>
      <LeaseLine task={task} devices={devices} theme={theme} />
    </View>
  );
}
