// Fork: the relay event feed (PLG-83) — opened by pressing the «Эстафета» badge (relay-control.tsx).
// The rows of `paseo-tasks relay events`: newest first, more on scroll, refreshes itself while open.
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useInfiniteQuery } from "@tanstack/react-query";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { RELAY_EVENT_TYPES, RELAY_FEED_PERIODS, relayEventsRpc, type RelayFeedEvent } from "../shared/relay-contract";
import { DevicesSection, useDevices } from "./lease-mark";
import { eventTone, flattenPages, formatEventTime, MAIN_TYPES, nextCursor, PERIOD_LABELS } from "./relay-feed-logic";

type Period = (typeof RELAY_FEED_PERIODS)[number];
type EventType = (typeof RELAY_EVENT_TYPES)[number];

const TYPE_ORDER: EventType[] = [...MAIN_TYPES, ...RELAY_EVENT_TYPES.filter((t) => !(MAIN_TYPES as readonly string[]).includes(t))];

function Chip({ theme, label, active, onPress, tone }: { theme: PluginTheme; label: string; active: boolean; onPress(): void; tone?: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.accent : theme.colors.surface0,
      }}
    >
      <Text style={{ color: active ? theme.colors.accentForeground : (tone ?? theme.colors.foreground), fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

function ChipRow({ children }: { children: React.ReactNode }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, paddingRight: 8 }}>
      {children}
    </ScrollView>
  );
}

function toneColor(theme: PluginTheme, type: EventType): string | undefined {
  const tone = eventTone(type);
  return tone === "danger" ? theme.colors.statusDanger : tone === "warning" ? theme.colors.statusWarning : undefined;
}

function EventRow({ event, theme, onOpenTask }: { event: RelayFeedEvent; theme: PluginTheme; onOpenTask(key: string): void }) {
  const tone = toneColor(theme, event.type);
  return (
    <View
      style={{
        paddingVertical: 8,
        paddingHorizontal: 10,
        gap: 3,
        borderLeftWidth: 3,
        borderLeftColor: tone ?? "transparent",
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: tone ? theme.colors.surface1 : "transparent",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>{formatEventTime(event.at)}</Text>
        <Text style={{ color: tone ?? theme.colors.foreground, fontSize: 12, fontWeight: "700" }}>{event.type}</Text>
        {event.taskKey ? (
          <Pressable accessibilityRole="link" accessibilityLabel={`Открыть ${event.taskKey}`} onPress={() => onOpenTask(event.taskKey!)} hitSlop={6}>
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600", textDecorationLine: "underline" }}>{event.taskKey}</Text>
          </Pressable>
        ) : null}
        {event.dryRun ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>dry-run</Text> : null}
      </View>
      <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 18 }}>
        {event.text}
      </Text>
    </View>
  );
}

export function RelayFeedModal({
  open,
  onOpenChange,
  theme,
  onOpenTask,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  theme: PluginTheme;
  onOpenTask?: (taskKey: string) => void;
}) {
  const listEvents = useRpc(relayEventsRpc);
  const devices = useDevices();
  const [period, setPeriod] = useState<Period>("24h");
  const [project, setProject] = useState<string | null>(null);
  const [type, setType] = useState<EventType | null>(null);

  const query = useInfiniteQuery({
    queryKey: ["tasks", "relayEvents", period, project, type],
    queryFn: ({ pageParam }) => listEvents({ period, project, type, before: pageParam ?? null }),
    initialPageParam: undefined as { at: string; id: number } | undefined,
    getNextPageParam: nextCursor,
    enabled: open,
    refetchInterval: open ? 10_000 : false,
  });
  const rows = useMemo(() => flattenPages(query.data?.pages ?? []), [query.data]);
  const firstPage = query.data?.pages[0];
  const projects = firstPage?.projects ?? (project ? [project] : []);

  const openTask = (key: string) => {
    onOpenChange(false);
    onOpenTask?.(key);
  };

  const footer = query.isFetchingNextPage ? (
    <ActivityIndicator style={{ padding: 12 }} color={theme.colors.foregroundMuted} />
  ) : rows.length > 0 ? (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, padding: 12, textAlign: "center" }}>
      {query.hasNextPage ? "Прокрутите, чтобы загрузить ещё" : `Все события за ${PERIOD_LABELS[period]} · ${rows.length}`}
    </Text>
  ) : null;

  return (
    <Modal title="Лента эстафеты" icon={<Icon name="ListTree" size={18} color={theme.colors.foreground} />} open={open} onOpenChange={onOpenChange}>
      <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }} style={{ flex: 1 }}>
        <View style={{ flex: 1, minHeight: 360 }}>
          <DevicesSection devices={devices} theme={theme} onOpenTask={openTask} />
          <View style={{ gap: 8, paddingHorizontal: 12, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
            <ChipRow>
              {RELAY_FEED_PERIODS.map((p) => (
                <Chip key={p} theme={theme} label={PERIOD_LABELS[p]} active={period === p} onPress={() => setPeriod(p)} />
              ))}
            </ChipRow>
            <ChipRow>
              <Chip theme={theme} label="Все проекты" active={project === null} onPress={() => setProject(null)} />
              {projects.map((p) => (
                <Chip key={p} theme={theme} label={p} active={project === p} onPress={() => setProject(p)} />
              ))}
            </ChipRow>
            <ChipRow>
              <Chip theme={theme} label="Все типы" active={type === null} onPress={() => setType(null)} />
              {TYPE_ORDER.map((t) => (
                <Chip key={t} theme={theme} label={t} active={type === t} tone={toneColor(theme, t)} onPress={() => setType(t)} />
              ))}
            </ChipRow>
          </View>
          {query.isError ? (
            <View style={{ padding: 16, gap: 8 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
                Не удалось прочитать ленту: {query.error instanceof Error ? query.error.message : String(query.error)}
              </Text>
              <Pressable accessibilityRole="button" onPress={() => void query.refetch()}>
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>Повторить</Text>
              </Pressable>
            </View>
          ) : query.isPending ? (
            <ActivityIndicator style={{ padding: 24 }} color={theme.colors.foregroundMuted} />
          ) : (
            <FlatList
              style={{ flex: 1 }}
              data={rows}
              keyExtractor={(event) => String(event.id)}
              renderItem={({ item }) => <EventRow event={item} theme={theme} onOpenTask={openTask} />}
              onEndReached={() => {
                if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
              }}
              onEndReachedThreshold={0.5}
              ListEmptyComponent={
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, padding: 16 }}>
                  Нет событий с {firstPage ? formatEventTime(firstPage.since) : "…"}
                </Text>
              }
              ListFooterComponent={footer}
            />
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}
