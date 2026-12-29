// What a waiting agent asks for, in one line for the feed and the notice (PLG-141): the tool and
// its command, path, address or question, cut to 200 characters. Without it the feed said only
// «агент ждёт разрешения», and the duty engineer had to dig the request out of `paseo permit ls`.

export const PERMISSION_TARGET_MAX = 200;
const REASON_MAX = 200;

type Detail = { type?: unknown; command?: unknown; filePath?: unknown; url?: unknown; query?: unknown };

export type RawPermission = {
  id?: string;
  name?: string;
  title?: string;
  description?: string;
  input?: Record<string, unknown> | null;
  detail?: Detail | null;
};

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

const cut = (value: string, max: number) => {
  const line = oneLine(value);
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

const str = (value: unknown): string => {
  if (typeof value === "string") return value;
  // Codex gives a command as an argument list.
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join(" ");
  return "";
};

// The command, path, address or question of the request; "" when the request names none.
function target(request: RawPermission): string {
  const detail = request.detail ?? {};
  const input = request.input ?? {};
  const firstQuestion = Array.isArray(input.questions)
    ? str((input.questions[0] as { question?: unknown } | undefined)?.question)
    : "";
  return [
    str(detail.command),
    str(detail.filePath),
    str(detail.url),
    str(detail.query),
    str(input.command),
    str(input.cmd),
    str(input.file_path),
    str(input.filePath),
    str(input.notebook_path),
    str(input.path),
    str(input.url),
    str(input.pattern),
    firstQuestion,
    str(input.plan),
  ].find((value) => value.trim() !== "") ?? "";
}

// «Bash: `rm -rf *` — Dangerous rm operation on '*'…». The reason (the provider's description) is
// kept short and only when it says more than the target itself.
export function describePermission(request: RawPermission): string {
  const tool = oneLine(request.name || request.title || "") || "инструмент";
  const what = target(request);
  const description = oneLine(request.description ?? "");
  if (!what) return description ? `${tool}: ${cut(description, PERMISSION_TARGET_MAX)}` : tool;
  const reason = description && !description.includes(oneLine(what)) && !oneLine(what).includes(description)
    ? ` — ${cut(description, REASON_MAX)}`
    : "";
  return `${tool}: \`${cut(what, PERMISSION_TARGET_MAX).replace(/`/g, "'")}\`${reason}`;
}
