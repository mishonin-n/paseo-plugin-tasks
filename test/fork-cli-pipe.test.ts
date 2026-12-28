// fork: the generated paseo-tasks CLI writes its whole output into a pipe (PLG-23, FORK.md).
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTasksBridge } from "../server/bridge";
import type { TasksApiStore, TasksDomain } from "../server/domain";

describe("generated paseo-tasks CLI output into a pipe", () => {
  let dir: string;
  let server: Server | null = null;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tasks-cli-pipe-"));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    await rm(dir, { recursive: true, force: true });
  });

  // The script the plugin installs as bin/paseo-tasks, pointed at a fake bridge that answers `reply`.
  async function cliAgainst(reply: { exitCode: number; stdout: string; stderr?: string }) {
    const bridge = await startTasksBridge({ dataDir: dir } as unknown as TasksApiStore, {} as TasksDomain);
    const script = join(dir, "cli.mjs");
    await writeFile(script, await readFile(join(dir, "bin", "paseo-tasks"), "utf8"));
    await bridge.close();

    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ stderr: "", ...reply }));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    const bridgeFile = join(dir, "fake-bridge.json");
    await writeFile(bridgeFile, JSON.stringify({ url: `http://127.0.0.1:${addr.port}`, token: "t" }));
    return { script, bridgeFile };
  }

  // Runs the CLI with stdout into a pipe whose reader starts late, so the pipe buffer (64 KB) fills.
  function runIntoSlowPipe(script: string, bridgeFile: string, outFile: string) {
    const cmd = `"${process.execPath}" "${script}" show X --json | { sleep 0.3; cat > "${outFile}"; }; echo "\${PIPESTATUS[0]}"`;
    return new Promise<{ code: string; stderr: string }>((resolve, reject) => {
      execFile("bash", ["-c", cmd], { env: { ...process.env, PASEO_TASKS_BRIDGE_FILE: bridgeFile } }, (error, stdout, stderr) =>
        error ? reject(error) : resolve({ code: stdout.trim(), stderr }));
    });
  }

  it("delivers more than 200 KB whole and parseable", async () => {
    const payload = JSON.stringify({ items: Array.from({ length: 3000 }, (_, i) => ({ i, text: "x".repeat(100) })) });
    expect(payload.length).toBeGreaterThan(200 * 1024);
    const { script, bridgeFile } = await cliAgainst({ exitCode: 0, stdout: payload });
    const out = join(dir, "out.json");
    const { code } = await runIntoSlowPipe(script, bridgeFile, out);
    const got = await readFile(out, "utf8");
    expect(got.length).toBe(payload.length + 1);
    expect(JSON.parse(got)).toEqual(JSON.parse(payload));
    expect(code).toBe("0");
  }, 20_000);

  it("keeps the exit code of the command with a long output", async () => {
    const payload = "y".repeat(300 * 1024);
    const { script, bridgeFile } = await cliAgainst({ exitCode: 3, stdout: payload });
    const out = join(dir, "out.txt");
    const { code } = await runIntoSlowPipe(script, bridgeFile, out);
    expect((await readFile(out, "utf8")).length).toBe(payload.length + 1);
    expect(code).toBe("3");
  }, 20_000);
});
