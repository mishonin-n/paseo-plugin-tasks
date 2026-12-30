// Pause / resume / status of the relay (owner decision 2026-12-26, design §4.1).
// One place for the board button (RPC) and `paseo-tasks relay pause|resume|status`.
// The pause lives in the plugin database; relay.json `paused` is only the default.
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import type { TasksApiStore } from "../domain";
import type { RelayStatus } from "../../shared/relay-contract";
import { readRelayConfig, relayConfigPath } from "./config";
import type { Action } from "./model";
import { createRelayState, type RelayState } from "./state";
import { leaseDbPath, readDevices } from "../fork/leases";

export type PassSummary = Extract<Action, { kind: "summary" }> & { at: string };

interface ActiveRelay {
  state: RelayState;
  summaries: Map<string, PassSummary>;
  schedule(delayMs?: number): void;
}

let active: ActiveRelay | null = null;

export function registerActiveRelay(relay: ActiveRelay | null): void {
  active = relay;
}

function stateOf(store: TasksApiStore): RelayState {
  return active?.state ?? createRelayState(store.db);
}

const LABELS: Record<RelayStatus["state"], string> = {
  off: "выключена",
  error: "ошибка настроек",
  running: "работает",
  paused: "пауза",
  asleep: "спит",
  "no-quota": "нет квоты",
};

export function relayStatus(store: TasksApiStore): RelayStatus {
  const loaded = readRelayConfig(store.dataDir);
  // «Устройства и браузеры» (PLG-199): from the lease base, whatever the relay's state.
  const devices = readDevices(leaseDbPath());
  const base = { working: 0, queued: 0, pausedAt: null, pausedBy: null, source: null, detail: null, at: null, devices } as const;
  if (loaded.status === "missing") return { ...base, state: "off", label: LABELS.off, paused: false, detail: "нет relay.json" };
  if (loaded.status === "invalid") return { ...base, state: "error", label: LABELS.error, paused: false, detail: loaded.error };
  const chains = loaded.config.chains.filter((c) => c.enabled);
  if (chains.length === 0) return { ...base, state: "off", label: LABELS.off, paused: false, detail: "доска выключена (enabled: false)" };
  const state = stateOf(store);
  let working = 0;
  let queued = 0;
  const waits: NonNullable<RelayStatus["waits"]> = [];
  let pausedCount = 0;
  let asleepCount = 0;
  let noQuota = false;
  let at: string | null = null;
  let pausedAt: string | null = null;
  let pausedBy: string | null = null;
  let source: RelayStatus["source"] = null;
  for (const chain of chains) {
    const chainState = state.getChainState(chain.id);
    const paused = chainState.paused ?? chain.paused;
    if (paused) {
      pausedCount += 1;
      if (chainState.paused !== null) {
        source = "button";
        pausedAt = chainState.pausedAt;
        pausedBy = chainState.pausedBy;
      } else source ??= "file";
    }
    const summary = active?.summaries.get(chain.id);
    if (summary) {
      working += summary.working;
      queued += summary.queued;
      waits.push(...(summary.waits ?? []));
      if (summary.blocked.includes("launches")) noQuota = true;
      if (summary.asleep) asleepCount += 1;
      if (!at || summary.at > at) at = summary.at;
    } else {
      // No pass yet in this process: open runs are the best count we have.
      working += state.listOpenRuns(chain.id).length;
      if (chainState.asleepSince) asleepCount += 1;
    }
  }
  const allPaused = pausedCount === chains.length;
  const kind: RelayStatus["state"] = allPaused ? "paused" : noQuota ? "no-quota" : asleepCount === chains.length ? "asleep" : "running";
  const limit = chains.map((c) => c.limits.launchesPerDay).join("/");
  const detail = kind === "no-quota" ? `лимит запусков на сутки (${limit}) исчерпан` : allPaused && working > 0 ? "работающие доделывают ход" : null;
  return { state: kind, label: LABELS[kind], paused: allPaused, working, queued, pausedAt, pausedBy, source, detail, at, devices, waits };
}

export function setRelayPaused(store: TasksApiStore, paused: boolean, by: string): RelayStatus {
  const loaded = readRelayConfig(store.dataDir);
  if (loaded.status !== "ok") return relayStatus(store);
  const state = stateOf(store);
  const at = new Date().toISOString();
  const text = paused
    ? `Пауза (${by}): новые запуски не начинаются, работающие доделывают ход.`
    : `Продолжено (${by}): эстафета снова запускает агентов.`;
  for (const chain of loaded.config.chains.filter((c) => c.enabled)) {
    const before = state.getChainState(chain.id);
    if ((before.paused ?? chain.paused) === paused && before.paused !== null) continue;
    state.updateChainState(chain.id, { paused, pausedAt: at, pausedBy: by });
    state.addEvent({ chainId: chain.id, taskId: null, taskKey: null, type: "pause", text, actor: by, dryRun: chain.mode === "dry-run" });
    console.info(`Tasks relay: [${chain.id}] ${text}`);
  }
  active?.schedule(0);
  return relayStatus(store);
}

/** The system opener for a file: xdg-open on Linux, open on macOS, start on Windows. */
export function fileOpener(path: string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "open", args: [path] };
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", path] };
  return { command: "xdg-open", args: [path] };
}

// Gear on the relay badge (PLG-190): relay.json in the default editor. The symlink in the plugin data
// is resolved, so the editor opens the real file (factory board/relay.json) and saves there.
export async function openRelayConfig(store: TasksApiStore): Promise<{ path: string }> {
  const link = relayConfigPath(store.dataDir);
  if (!existsSync(link)) throw new Error(`relay.json нет: ${link}`);
  const path = realpathSync(link);
  const { command, args } = fileOpener(path);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", (error) => reject(new Error(`не открыть ${path}: ${error.message}`)));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
  return { path };
}
