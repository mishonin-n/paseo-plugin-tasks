// Fork: the relay badge in the board header (FORK.md, design §4.1): pause / resume and the gear
// that opens relay.json (PLG-190) are icons on the badge itself.
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { relayOpenConfigRpc, relaySetPausedRpc, relayStatusRpc, type RelayStatus } from "../shared/relay-contract";
import { RelayFeedModal } from "./relay-feed";

const QUERY_KEY = ["tasks", "relayStatus"] as const;

function agentsText(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "агент" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "агента" : "агентов";
  return `${count} ${word}`;
}

function dotColor(theme: PluginTheme, status: RelayStatus): string {
  if (status.state === "running") return theme.colors.statusSuccess;
  if (status.state === "paused" || status.state === "no-quota") return theme.colors.statusWarning;
  if (status.state === "error") return theme.colors.statusDanger;
  return theme.colors.foregroundMuted;
}

// Pressing the label opens the event feed (PLG-83); the pause and gear icons sit on the same badge.
export function RelayControl({ theme, compact, onOpenTask }: { theme: PluginTheme; compact: boolean; onOpenTask?: (taskKey: string) => void }) {
  const getStatus = useRpc(relayStatusRpc);
  const setPaused = useRpc(relaySetPausedRpc);
  const openConfigFile = useRpc(relayOpenConfigRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [feedOpen, setFeedOpen] = useState(false);
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: () => getStatus({}), refetchInterval: 5000 });
  const status = query.data;
  if (!status || status.state === "off") return null;

  const toggle = async () => {
    setBusy(true);
    try {
      const next = await setPaused({ paused: !status.paused });
      queryClient.setQueryData(QUERY_KEY, next);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const openConfig = async () => {
    try {
      await openConfigFile({});
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  const title = status.detail ? `${status.label} — ${status.detail}` : status.label;
  const iconButton = ({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
    width: 20,
    height: 20,
    borderRadius: 999,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    backgroundColor: hovered ? theme.colors.surface0 : "transparent",
    opacity: pressed ? 0.6 : 1,
  });
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 2,
        paddingLeft: 8,
        paddingRight: 3,
        paddingVertical: 2,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Эстафета: ${title}, работает ${agentsText(status.working)}. Открыть ленту событий`}
        onPress={() => setFeedOpen(true)}
        style={({ pressed }: { pressed: boolean }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 2,
          paddingRight: 2,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <View style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: dotColor(theme, status) }} />
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
          {compact ? status.label : `Эстафета: ${status.label}`}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>· {agentsText(status.working)}</Text>
        <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
      </Pressable>
      <RelayFeedModal open={feedOpen} onOpenChange={setFeedOpen} theme={theme} onOpenTask={onOpenTask} />
      {status.state !== "error" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={status.paused ? "Продолжить эстафету" : "Пауза эстафеты"}
          disabled={busy}
          onPress={() => void toggle()}
          style={(state: { hovered?: boolean; pressed: boolean }) => ({ ...iconButton(state), opacity: busy ? 0.5 : iconButton(state).opacity })}
        >
          <Icon
            name={status.paused ? "Play" : "Pause"}
            size={12}
            color={status.paused ? theme.colors.statusWarning : theme.colors.foregroundMuted}
          />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Настройки эстафеты: открыть relay.json в редакторе"
        onPress={() => void openConfig()}
        style={iconButton}
      >
        <Icon name="Settings" size={12} color={status.state === "error" ? theme.colors.statusDanger : theme.colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}
