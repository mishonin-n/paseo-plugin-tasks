// Fork: pure helpers of «Устройства и браузеры» (PLG-199, FORK.md «Leases of shared resources»), tested in
// test/fork-leases.test.ts. The devices come with the relay status (`tasks.relay_status` → `devices`).
import type { Device, DeviceLease } from "../shared/relay-contract";

/** «12 мин», «40 с» — as `agent-lease`. */
export function leftText(sec: number | null): string {
  if (sec === null) return "—";
  const s = Math.max(0, sec);
  return s >= 90 ? `${Math.round(s / 60)} мин` : `${Math.round(s)} с`;
}

const sameKey = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

/** What the task's agents hold and wait for: «Держит эмулятор android-emu · осталось 12 мин», «Ждёт телефон … · место 1, держит PLG-7». */
export function taskLeaseLines(devices: readonly Device[] | null | undefined, taskKey: string): { text: string; waiting: boolean }[] {
  const lines: { text: string; waiting: boolean }[] = [];
  for (const d of devices ?? []) {
    for (const h of d.holders) {
      if (sameKey(h.holderKey, taskKey)) lines.push({ text: `Держит ${d.noun} ${d.resource} · осталось ${leftText(h.leftSec)}`, waiting: false });
    }
    for (const q of d.queue) {
      if (!sameKey(q.holderKey, taskKey)) continue;
      const holders = [...new Set(d.holders.map((h) => h.holderKey))];
      lines.push({ text: `Ждёт ${d.noun} ${d.resource} · место ${q.position}, ${holders.length > 0 ? `держит ${holders.join(", ")}` : "держателя нет"}`, waiting: true });
    }
  }
  return lines;
}

export function holderText(l: DeviceLease): string {
  return l.label + (l.role ? ` (${l.role})` : "");
}

/** Busy resources first, then by name; free browsers stay in the list (the owner sees what there is). */
export function sortDevices(devices: readonly Device[]): Device[] {
  const busy = (d: Device) => (d.holders.length > 0 || d.queue.length > 0 ? 0 : 1);
  return [...devices].sort((a, b) => busy(a) - busy(b) || a.resource.localeCompare(b.resource));
}
