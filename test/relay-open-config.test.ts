// Gear on the relay badge (PLG-190): which opener runs and what happens without relay.json.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TasksApiStore } from "../server/domain";
import { fileOpener, openRelayConfig } from "../server/relay/control";

describe("relay config opener", () => {
  it("uses the platform's default opener", () => {
    expect(fileOpener("/a/relay.json", "linux")).toEqual({ command: "xdg-open", args: ["/a/relay.json"] });
    expect(fileOpener("/a/relay.json", "darwin")).toEqual({ command: "open", args: ["/a/relay.json"] });
    expect(fileOpener("C:\\a\\relay.json", "win32")).toEqual({ command: "cmd", args: ["/c", "start", "", "C:\\a\\relay.json"] });
  });

  it("says so when there is no relay.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-open-"));
    try {
      await expect(openRelayConfig({ dataDir: dir } as TasksApiStore)).rejects.toThrow("relay.json нет");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
