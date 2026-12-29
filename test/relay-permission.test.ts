// PLG-141: the feed and the notice name what a waiting agent asks for.
import { describe, expect, it } from "vitest";
import { describePermission, PERMISSION_TARGET_MAX } from "../server/relay/permission";

describe("describePermission", () => {
  it("a shell command: the tool, the command and the provider's reason (DST-66, 28.12)", () => {
    const text = describePermission({
      id: "permission-9724e2c9",
      name: "Bash",
      description: "Dangerous rm operation on '*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove",
      input: { command: "mkdir -p /mnt/d/tmp/dst66-trace && cd /mnt/d/tmp/dst66-trace && rm -rf * && cp t.zip ." },
    });
    expect(text).toBe("Bash: `mkdir -p /mnt/d/tmp/dst66-trace && cd /mnt/d/tmp/dst66-trace && rm -rf * && cp t.zip .` — Dangerous rm operation on '*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove");
  });

  it("the command is cut to 200 characters and kept on one line (AUT-11, 28.12)", () => {
    const command = `cd /home/nik/.paseo/plugin-data/tasks/review-copies/aut-11-62aab671;\nsed -n '/Comments/,$p' /home/nik/.claude-config/claude-mishonin-t/projects/x/tool-results/b6gtn7yk9.txt | head -400 ${"x".repeat(200)}`;
    const text = describePermission({ name: "Bash", input: { command }, description: "Claude requested permissions to edit b6gtn7yk9.txt which is a sensitive file." });
    const quoted = text.match(/^Bash: `([^`]*)`/)![1]!;
    expect(quoted.length).toBe(PERMISSION_TARGET_MAX + 1); // 200 characters and «…»
    expect(quoted.endsWith("…")).toBe(true);
    expect(quoted).not.toContain("\n");
    expect(quoted.startsWith("cd /home/nik/.paseo/plugin-data/tasks/review-copies/aut-11-62aab671; sed -n")).toBe(true);
    expect(text).toContain("which is a sensitive file");
  });

  it("a file tool: the path; the detail of the tool call wins over the raw input", () => {
    expect(describePermission({ name: "Write", input: { file_path: "/etc/hosts", content: "x" } })).toBe("Write: `/etc/hosts`");
    expect(describePermission({ name: "Edit", detail: { type: "edit", filePath: "/a/b.ts" }, input: { file_path: "/other" } })).toBe("Edit: `/a/b.ts`");
  });

  it("a Codex command as an argument list; a question; nothing but a description; nothing at all", () => {
    expect(describePermission({ name: "exec", input: { command: ["git", "push", "origin", "main"] } })).toBe("exec: `git push origin main`");
    expect(describePermission({ name: "AskUserQuestion", input: { questions: [{ question: "Пачка остаётся?" }] } })).toBe("AskUserQuestion: `Пачка остаётся?`");
    expect(describePermission({ name: "mcp__x__y", description: "Run y" })).toBe("mcp__x__y: Run y");
    expect(describePermission({})).toBe("инструмент");
  });

  it("a description that repeats the target is not added twice; backticks in a command do not break the quote", () => {
    expect(describePermission({ name: "Read", input: { file_path: "/x/y" }, description: "/x/y" })).toBe("Read: `/x/y`");
    expect(describePermission({ name: "Bash", input: { command: "echo `date`" } })).toBe("Bash: `echo 'date'`");
  });
});
