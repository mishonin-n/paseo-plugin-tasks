// Short instructions (task key, skill, facts only the code knows) and tolerant
// parsing of the lines the code reads (design/README.md §9, §10, §14, §19).
// Rules for the roles live in skills, not here.
import type { CopiedRepo } from "../fork/review-copy";
import { VERDICT_WORDS, type LeadItem } from "./epic-run";
import type { LeadPhase } from "./ladder";

// JS \b is ASCII-only, so Cyrillic words need explicit boundaries.
const END = String.raw`(?=$|[\s.,;:!?)\]»"'—–-])`;
const KEY = String.raw`[A-Za-z][A-Za-z0-9]{0,9}-\d+`;

const lines = (text: string) => text.split(/\r?\n/).map((line) => line.replace(/[*_`>]/g, "").trim());

function lastMatch(text: string, pattern: RegExp): RegExpMatchArray | null {
  let found: RegExpMatchArray | null = null;
  for (const line of lines(text)) {
    const match = line.match(pattern);
    if (match) found = match;
  }
  return found;
}

export interface KeyChoice {
  key: string | null;
  why: string;
}

const choice = (match: RegExpMatchArray | null): KeyChoice | null => {
  if (!match) return null;
  const value = match[1]!;
  const why = (match[2] ?? "").replace(/^[\s—–:-]+/, "").trim();
  return /^нет$/i.test(value) ? { key: null, why } : { key: value.toUpperCase(), why };
};

// «Предлагаю следующим: PLG-7 — почему» / «Предлагаю следующим: нет»
export function parseSuggestion(text: string): KeyChoice | null {
  return choice(lastMatch(text, new RegExp(String.raw`предлагаю\s+следующ\S*\s*:?\s*(${KEY}|нет)${END}(.*)$`, "i")));
}

// «Первой: PLG-7 — почему» / «Первой: нет»
export function parseFirstChoice(text: string): KeyChoice | null {
  return choice(lastMatch(text, new RegExp(String.raw`^первой\s*:\s*(${KEY}|нет)${END}(.*)$`, "i")));
}

// «Из бэклога: PLG-7 — почему», one line per task the handoff moved to Todo (§19b).
export function parseBacklogPicks(text: string): { key: string; why: string }[] {
  const pattern = new RegExp(String.raw`^[-•*\d.)\s]*из\s+б[эе]клога\s*:\s*(${KEY})${END}(.*)$`, "i");
  const out: { key: string; why: string }[] = [];
  for (const line of lines(text)) {
    const picked = choice(line.match(pattern));
    if (picked?.key) out.push({ key: picked.key, why: picked.why });
  }
  return out;
}

export type Verdict = "accepted" | "returned" | "owner";

// «Вердикт: принято» / «Вердикт: вернуть» / «Вердикт: приёмка владельца — почему»
export function parseVerdict(text: string): { verdict: Verdict; why: string } | null {
  const match = lastMatch(text, new RegExp(String.raw`^вердикт\s*:\s*(принято|принята|вернуть|при[её]мка\s+владельца)${END}(.*)$`, "i"));
  if (!match) return null;
  const word = match[1]!.toLowerCase();
  const verdict: Verdict = word.startsWith("принят") ? "accepted" : word.startsWith("вернуть") ? "returned" : "owner";
  return { verdict, why: (match[2] ?? "").replace(/^[\s—–:-]+/, "").trim() };
}

// The owner's «да» (decision 9): a comment that starts with one of these words, quoted or not
// («утверждаю» — PLG-132, the owner's word on the PLG-50 plan).
export function isOwnerYes(body: string): boolean {
  return new RegExp(String.raw`^[\s«"“„]*(да|ок|ok|okay|принято|принимаю|одобряю|одобрено|согласен|утверждаю|утверждено|апрув|approve|approved|\+|👍)${END}`, "i").test(body);
}

// The decision in a dispute (PLG-194): the executor and the reviewer did not agree within
// maxReworks returns, the relay asked the director for «принять как есть», «вернуть — что сделать»
// or to cancel. The answer's text (after «Директор:») → "accept" («принять как есть», «принимаю»,
// «да» — not «принять как есть нельзя»), "cancel" («отменить», «отмена»), else "return": the
// answer is what to do, and the executor takes it as remarks.
export type DisputeDecision = "accept" | "return" | "cancel";

export function disputeDecision(text: string): DisputeDecision {
  const accept = new RegExp(String.raw`^[\s«"“„]*(?:принять|принимаю|принято|принята|да)(?:\s+как\s+есть)?${END}`, "i").exec(text);
  if (accept && !/^[\s,»"]*(?:нельзя|не(?![а-яё]))/i.test(text.slice(accept[0].length))) return "accept";
  if (new RegExp(String.raw`^[\s«"“„]*(?:отменить|отменяю|отмена|отменяем)${END}`, "i").test(text)) return "cancel";
  return "return";
}

// The owner's own words: a Telegram reply arrives as the bridge's comment with the
// message quoted ("> 26.12 02:05: да"); an app comment is the text itself.
export function ownerReplyText(body: string): string {
  if (!body.startsWith("**Владелец ответил в Telegram**")) return body;
  const quoted = body.split("\n").filter((line) => line.startsWith(">")).map((line) => line.replace(/^>\s?(\d{1,2}\.\d{1,2}\s+\d{1,2}:\d{2}:\s*)?/, ""));
  return quoted.join("\n").trim();
}

// The part of an owner reply meant for one task. A batch of decisions asks to answer starting
// with the task key («PLG-5: да», outbox.ts), and the Telegram reply lands in the task of the
// first key, so: a line that starts with a key opens that key's answer (until the next key line);
// lines before any key belong to the task the comment is on (`onTask`). A comment on another task
// counts only through lines with this task's key. Null — the reply is not for this task.
export function ownerAnswerFor(body: string, taskKey: string, onTask: boolean): string | null {
  const keyLine = new RegExp(String.raw`^[\s*_\`]*(${KEY})[*_\`]*(?:\s*[:—–-]\s*|\s+|$)(.*)$`, "i");
  const parts = new Map<string, string[]>();
  let current = "";
  for (const line of ownerReplyText(body).split(/\r?\n/)) {
    const match = line.match(keyLine);
    if (match) {
      current = match[1]!.toUpperCase();
      // The rest of a key line is the start of its answer.
      parts.set(current, [...(parts.get(current) ?? []), match[2]!]);
      continue;
    }
    parts.set(current, [...(parts.get(current) ?? []), line]);
  }
  const text = (key: string) => (parts.get(key) ?? []).join("\n").trim();
  const own = parts.has(taskKey.toUpperCase()) ? text(taskKey.toUpperCase()) : null;
  if (own !== null) return own;
  if (!onTask) return null;
  const unaddressed = text("");
  if (unaddressed) return unaddressed;
  return [...parts.keys()].some((key) => key !== "") ? null : unaddressed;
}

export interface ExecutorPromptInput {
  baseBranch?: string | null;
  // The exact ref the relay branched the task worktree from (PLG-89), when the task names its base.
  baseRef?: string | null;
  // The executor works in the project's shared folder, not a worktree the relay branched (PLG-102).
  sharedFolder?: boolean;
  chain: string;
  key: string;
  skill: string;
  retryError?: string | null;
  resume?: { reason: string; reportCommentId: string | null; note: string | null; sameWorkspace: boolean } | null;
}

const RESUME_REASONS: Record<string, string> = {
  rework: "проверяющий вернул задачу на доработку",
  "owner-rework": "владелец вернул задачу с замечаниями",
  // PLG-194: the executor and the reviewer did not agree within maxReworks returns; the director said «вернуть».
  "dispute-rework": "исполнитель и проверяющий не сошлись за положенные круги, и решение выше — вернуть на доработку; что сделать — в комментарии-решении, оно важнее замечаний проверяющего",
  waiting: "дождались блокирующих задач",
  // PLG-35: the task waited in Todo until a time (`--wait-until`); the time came or the wait was taken off.
  "wait-until": "дождались срока ожидания",
  rethink: "блокирующую задачу отменили или удалили — пересмотри задачу: нужна ли она и что делать без блокирующей",
  // PLG-110: the task stood In Progress with its sessions closed or in error (a provider's limit).
  orphan: "прошлый исполнитель упал (сессия закрыта или в ошибке — например, по лимиту провайдера) и не вернулся; задача стояла в In Progress без исполнителя",
  // PLG-140: the executor's session was closed with the daemon (the Paseo app started again).
  // PLG-158: the executor asked its lead («Ведущему:» + ask-lead) and did not wait for the answer.
  "ask-lead": "ты спросил ведущего эпика («Ведущему:»), прошлый исполнитель не дождался ответа и закончил с отчётом; ответ ведущего — в комментариях задачи после вопроса (начинается с «Ведущий:»), работай с ним",
  // PLG-161: «влить и закрыть» did not merge the branch — a conflict with the base or red tests.
  merge: "«влить и закрыть» не влило ветку задачи в базовую — конфликт с базой или красные тесты; причина и вывод — в комментарии-замечаниях, исправь в той же ветке и сдай снова",
  restart: "демон Paseo перезапустили, и сессия прошлого исполнителя закрылась на середине работы; посмотри в ветке и рабочем месте, что уже сделано, и продолжи",
  // PLG-246: the executor's process did not start or its launcher went away («Failed to spawn … process»).
  spawn: "процесс прошлого исполнителя не запустился (сбой запуска процесса в Paseo, например при остановке приложения), и сессия оборвалась на середине работы без отчёта; посмотри в ветке и рабочем месте, что уже сделано, и продолжи",
};

export function executorInstructions(input: ExecutorPromptInput): string {
  const out = [`Задача ${input.key}, эстафета «${input.chain}». Работай по навыку \`${input.skill}\`.`];
  if (input.baseBranch && input.sharedFolder) {
    const ref = input.baseRef ?? input.baseBranch;
    out.push(`Базовая ветка задачи: ${input.baseBranch}${input.baseRef ? ` (эстафета взяла её как ${input.baseRef})` : ""}. Отдельного worktree нет: ты в общей папке проекта, и ветку от базы эстафета не создавала. Ветки задачи ещё нет — создай её сам от базы (\`git switch -c <ветка задачи> ${ref}\`); есть — продолжай её. Чужие ветки и незакоммиченные чужие изменения в общей папке не трогай. Проверяющий сравнит работу с этой базой. В базовую ветку не вливай без отдельного разрешения задачи.`);
  } else if (input.baseBranch) out.push(`Базовая ветка задачи: ${input.baseBranch}${input.baseRef ? ` (эстафета взяла её как ${input.baseRef})` : ""}. Новую ветку начинай от неё; продолжение веди в существующей ветке задачи. В базовую ветку не вливай без отдельного разрешения задачи.`);
  if (input.retryError) {
    out.push(`Это повтор: прошлая попытка упала с ошибкой «${input.retryError}».`);
  }
  if (input.resume) {
    const reason = RESUME_REASONS[input.resume.reason] ?? input.resume.reason;
    out.push(
      `Продолжение: ${reason}.` +
        (input.resume.note ? ` Замечания — комментарий ${input.resume.note}.` : "") +
        (input.resume.reportCommentId ? ` Отчёт прошлого исполнителя — комментарий ${input.resume.reportCommentId}.` : "") +
        (input.resume.sameWorkspace
          ? " Рабочее место и ветка те же: продолжи ветку, не начинай заново."
          : " Рабочее место прошлого исполнителя недоступно: найди его ветку в отчёте и продолжи её."),
    );
  }
  return out.join("\n");
}

export interface ReviewerPromptInput {
  baseBranch?: string | null;
  // A task's own base (PLG-89): the commit (or, without a recorded start, the ref) to diff from and
  // the executor's recorded start, or why there is none. Without them the base is the executor preset's.
  baseRef?: string | null;
  baseStart?: string | null;
  baseError?: string | null;
  chain: string;
  key: string;
  skill: string;
  round: number;
  maxRounds: number;
  reportCommentId: string | null;
  workspaceDirectory: string | null;
  // The executor's folder that is no longer on disk ("?" — its workspace is gone too), PLG-68.
  executorPlaceGone?: string | null;
  // The reviewer's own temporary copy and the HEAD it was cut at (§14.1).
  copyDirectory?: string | null;
  copyHead?: string | null;
  // What the copy holds: each repository, its copy and commit (PLG-28).
  copyRepos?: readonly CopiedRepo[] | null;
}

const SELF_COPY = "`git -C <репозиторий> worktree add --detach <путь вне рабочего места исполнителя> <коммит>`";

// Where each repository of the reviewer's copy is and which commit it holds (PLG-28).
function copyLines(repos: readonly CopiedRepo[]): string[] {
  const short = (sha: string) => sha.slice(0, 12);
  const lines = repos.map((r) => {
    const where = { external: "отдельный репозиторий", nested: "вложенный репозиторий", submodule: "подмодуль", root: "репозиторий" }[r.place] + ` ${r.repo}`;
    const from =
      r.from === "report"
        ? `коммит ${short(r.head)} из отчёта исполнителя${r.branch ? ` (ветка ${r.branch})` : ""}`
        : r.place === "submodule"
          ? `коммит ${short(r.head)}, записанный в родительском репозитории`
          : `HEAD ${short(r.head)} (в отчёте коммита этого репозитория нет)`;
    return `- ${where} → ${r.path}: ${from}`;
  });
  const named = repos.some((r) => r.from === "report");
  return [
    `Что в копии:\n${lines.join("\n")}`,
    named
      ? `Сверь с отчётом: если работа ещё в каком-то репозитории или на другом коммите, которых здесь нет, — сделай копию нужного коммита сам: ${SELF_COPY}, и проверяй там.`
      : `В отчёте исполнителя код не нашёл ни одного коммита, поэтому копия — с HEAD рабочего места исполнителя, а это может быть не его работа. Найди в отчёте репозиторий и коммит (вложенный репозиторий, отдельный репозиторий задачи) и сделай копию нужного коммита сам: ${SELF_COPY}; проверяй там.`,
  ];
}

// The reviewer diffs from the commit the executor's branch stands on: a base ref that lags or moved
// on would put the base's own commits into the task's diff (PLG-89 review rounds 2 and 3).
function baseLine(branch: string, ref: string | null, start: string | null, error: string | null): string {
  if (ref && start) {
    const from = ref === start ? "это коммит базы на старте исполнителя" : `ветка исполнителя начата от ${start}, потом в неё взяли более новую базу`;
    return `Базовая ветка задачи: ${branch}. Точка сравнения — ${ref}: ${from}. Сравни изменения через git diff ${ref}...HEAD и git log ${ref}..HEAD; саму ветку базы вместо него не подставляй — она могла уйти вперёд.`;
  }
  if (ref) return `Базовая ветка задачи: ${branch}. Коммит старта исполнителя не записан, эстафета берёт базу как ${ref}. Сравни изменения через git diff ${ref}...HEAD и git log ${ref}..HEAD; другой ref базы не подставляй.`;
  if (error) return `Базовая ветка задачи: ${branch} — эстафета её не нашла (${error}). Сообщи об этом в вердикте: не подменяй её другой веткой.`;
  return `Базовая ветка задачи: ${branch}. Для diff найди refs/heads/${branch}, иначе refs/remotes/origin/${branch}; сравни изменения через git diff <найденный-ref>...HEAD и git log <найденный-ref>..HEAD. Если базы нет, сообщи об этом в вердикте: не подменяй её другой веткой.`;
}

export function reviewerInstructions(input: ReviewerPromptInput): string {
  return [
    `Задача ${input.key}, эстафета «${input.chain}». Ты проверяющий: работай по навыку \`${input.skill}\`.`,
    ...(input.baseBranch ? [baseLine(input.baseBranch, input.baseRef ?? null, input.baseStart ?? null, input.baseError ?? null)] : []),
    `Круг проверки ${input.round} из ${input.maxRounds}.` +
      (input.reportCommentId ? ` Отчёт исполнителя — комментарий ${input.reportCommentId}.` : " Отчёт исполнителя — последний комментарий агента в задаче.") +
      (input.workspaceDirectory ? ` Рабочее место исполнителя: ${input.workspaceDirectory}.` : "") +
      (input.executorPlaceGone
        ? ` Рабочего места исполнителя${input.executorPlaceGone === "?" ? "" : ` ${input.executorPlaceGone}`} больше нет (исполнитель убрал его после отчёта): работу ищи по коммитам и ветке из отчёта${input.copyDirectory ? ", копия сделана из репозитория проекта" : ""}.`
        : ""),
    input.copyDirectory
      ? input.copyRepos?.length
        ? `Ты работаешь в своей временной копии ${input.copyDirectory} — git worktree на коммите ${input.copyHead?.slice(0, 12) ?? ""}. Проверки и тесты запускай здесь. Рабочее место исполнителя только читай: ничего там не правь, не коммить и не переключай ветки. В копии переключать коммит можно (\`git checkout --detach <коммит>\`), коммитить нельзя: коммит в копии отменяет вердикт. Незакоммиченного исполнителя в копии нет. Копия удаляется после проверки.\n${copyLines(input.copyRepos).join("\n")}`
        : `Ты работаешь в своей временной копии ${input.copyDirectory} — git worktree на HEAD исполнителя ${input.copyHead?.slice(0, 12) ?? ""} (вложенные репозитории — тоже копии на их HEAD). Проверки и тесты запускай здесь. Рабочее место исполнителя только читай: ничего там не правь, не коммить и не переключай ветки. Нужна другая ветка — \`git checkout --detach <ветка>\` в копии. Незакоммиченного исполнителя в копии нет. Копия удаляется после проверки.`
      : `Своей копии нет: рабочее место исполнителя только читай — ничего не правь и не коммить. Копию нужного коммита из отчёта сделай сам: ${SELF_COPY}.`,
    "Код читает последнюю строку твоего комментария: `Вердикт: принято`, `Вердикт: вернуть` или `Вердикт: приёмка владельца — почему`.",
  ].join("\n");
}

export interface HandoffPromptInput {
  chain: string;
  skill: string;
  planFile: string | null;
  projects: readonly string[];
  limits: string;
  board: readonly string[];
  reports: readonly { key: string; outcome: string; body: string }[];
  queue: readonly string[];
  journal: readonly string[];
  // Todo below todoMin (§19b): how many are there and how many are wanted.
  refill?: { todo: number; min: number; held?: readonly string[] } | null;
  // Inbox cards (key · title) to sort into their projects.
  inbox?: readonly string[];
  // New owner comments on tasks that wait on the owner and in the home task (§10.3).
  ownerReplies?: readonly { key: string; status: string; body: string }[];
  // The last «Первой» that still waits in Todo for a free slot (PLG-30).
  pendingFirst?: string | null;
  // The plan file changed since the last handoff (PLG-70: the handoff is told to read it again).
  planChanged?: boolean;
  // The first attempt of this handoff failed; this is its retry.
  retry?: boolean;
}

// The reason of a handoff run woken by a changed plan (relay_runs.reason), read back by its retry.
export const HANDOFF_PLAN_REASON = "handoff:plan";

// What woke a handoff run, kept in relay_runs.reason for its retry (PLG-70, PLG-137): its first
// launch moves planMtimeSeen and ownerSeen, so the retry reads the plan and the owner's replies
// (comment ids) from here. «handoff:plan», «handoff:owner=c1,c2», «handoff:plan;owner=c1,c2».
export function handoffRunReason(wake: { planChanged?: boolean; ownerReplies?: readonly string[] }): string | null {
  const replies = wake.ownerReplies ?? [];
  if (!wake.planChanged && replies.length === 0) return null;
  if (replies.length === 0) return HANDOFF_PLAN_REASON;
  return `handoff:${wake.planChanged ? "plan;" : ""}owner=${replies.join(",")}`;
}

export function handoffRunOf(run: { reason: string | null } | null): { planChanged: boolean; ownerReplies: string[] } {
  const match = /^handoff:(plan)?(?:;?owner=(.*))?$/.exec(run?.reason ?? "");
  if (!match) return { planChanged: false, ownerReplies: [] };
  return { planChanged: match[1] === "plan", ownerReplies: (match[2] ?? "").split(",").map((id) => id.trim()).filter(Boolean) };
}

// Why the handoff was launched (PLG-70): 27.12 a handoff woken by a changed plan was not told so and
// did not open the plan. Each reason the code woke it for is named, the changed plan first.
export function handoffReasons(input: HandoffPromptInput): string[] {
  return [
    input.planChanged
      ? `Общий план изменился с прошлого запуска — прочитай его (${input.planFile ?? "(не задан)"}) и паспорта проектов заново, до разбора доски: приоритеты могли смениться.`
      : null,
    input.reports.length > 0 ? `Пришли отчёты: ${input.reports.map((r) => r.key).join(", ")} (ниже).` : null,
    input.refill ? `Пополнение Todo: в Todo ${input.refill.todo} из ${input.refill.min} (ниже).` : null,
    input.inbox && input.inbox.length > 0 ? `Входящие: ${input.inbox.length} (ниже).` : null,
    input.ownerReplies && input.ownerReplies.length > 0 ? `Ответил владелец: ${input.ownerReplies.map((r) => r.key).join(", ")} (ниже).` : null,
    input.retry ? "Повтор: прошлый запуск передающего не удался, сделай его шаг заново." : null,
  ].filter((line): line is string => line !== null);
}

// Todo tasks the queue will not start today are not counted for todoMin (PLG-135).
const refillHeldText = (held: readonly string[] | undefined) =>
  held && held.length > 0 ? `; не считаются ${held.join(", ")} — сегодня их не запустить (дневной лимит задачи или два сбоя), снова в очереди завтра` : "";

export function handoffInstructions(input: HandoffPromptInput): string {
  const section = (title: string, items: readonly string[]) =>
    `${title}:\n${items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- (пусто)"}`;
  return [
    `Ты передающий эстафеты «${input.chain}». Работай по навыку \`${input.skill}\`.`,
    `Общий план: ${input.planFile ?? "(не задан)"}. Проекты: ${input.projects.join(", ")}. ${input.limits}`,
    section("Причина запуска", handoffReasons(input)),
    section("Доска (ключ · статус · приоритет · метки · заголовок)", input.board),
    section("Очередь, как её посчитал код", input.queue),
    ...(input.pendingFirst
      ? [`Прошлый выбор ${input.pendingFirst} ещё ждёт запуска (место занято). Меняй его, только если есть причина важнее.`]
      : []),
    input.reports.length > 0
      ? `Отчёты закончивших исполнителей:\n${input.reports.map((r) => `### ${r.key} (${r.outcome})\n${r.body}`).join("\n\n")}`
      : "Отчётов закончивших исполнителей нет.",
    section("Последние записи журнала", input.journal),
    ...(input.refill
      ? [`Пополнение: в Todo ${input.refill.todo} из ${input.refill.min} (todoMin)${refillHeldText(input.refill.held)}. Перенеси из Backlog самые важные по плану и приоритетам, задачи с меткой later не трогай.`]
      : []),
    ...(input.ownerReplies && input.ownerReplies.length > 0
      ? [`Владелец ответил (разбери по навыку, шаг «Ответы владельца»):\n${input.ownerReplies.map((r) => `### ${r.key} (${r.status})\n${r.body}`).join("\n\n")}`]
      : []),
    ...(input.inbox && input.inbox.length > 0
      ? [`${section("Входящие: разбери каждую — перенеси в подходящий проект доски (`paseo-tasks move KEY --project P`, ключ сменится), а если подходящего нет, оставь во входящих: её выполнит исполнитель в рабочем месте входящих", input.inbox)}`]
      : []),
    "Код читает из ответа строки `Из бэклога: <KEY> — почему` (по одной на задачу, которую ты действительно перенёс в Todo; задачу, оставшуюся в Backlog, так не называй) и последнюю строку: `Первой: <KEY> — почему` или `Первой: нет`. Первой можно назвать только задачу исполнителя из очереди (не проверку): она в Todo, без question, на ней никто не работает. Задачу In Progress не называй — она уже запущена.",
  ].join("\n\n");
}

export const REPORT_REQUEST =
  "Эстафета: ход закончился, а статус задачи не изменился. Оставь отчёт комментарием (последняя строка «Предлагаю следующим: …») и поставь статус по навыку исполнителя.";

export const VERDICT_REQUEST =
  "Эстафета: ход закончился без вердикта. Напиши комментарий в задачу, последней строкой — «Вердикт: принято», «Вердикт: вернуть» или «Вердикт: приёмка владельца — почему».";

// ── Lists of questions (PLG-49) ──
// A role up the ladder answers in the task: «Директор: …», «Директор 27.12: …», «Ответ директора: …»,
// «Решение продакта: …» (bold allowed). «Директор: к владельцу …» or «к директору: …» passes the
// question up and is no answer (ladderHandoff). Null — not an answer of these roles.
export function ladderAnswer(body: string, roles: readonly string[]): { role: string; text: string } | null {
  const reply = ladderReply(body, roles);
  return reply && !passesUp(reply.text) ? reply : null;
}

// A role's comment that passes the question up: «Директор: в пачку владельцу …», «Продакт: к
// директору …» — also further on in the first sentence (PLG-125, AUT-11 28.12: «Директор: срочным
// сообщением владельца не бужу — в пачку владельцу 28.12, 19:00, …» was taken for an answer and
// the question went back to Todo without the owner), or a comment that says the question still
// waits for the owner (PLG-204). The role, or null.
export function ladderHandoff(body: string, roles: readonly string[]): string | null {
  const reply = ladderReply(body, roles);
  return reply && passesUp(reply.text) ? reply.role : null;
}

function ladderReply(body: string, roles: readonly string[]): { role: string; text: string } | null {
  for (const role of roles) {
    const word = role.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!word) continue;
    const pattern = new RegExp(
      String.raw`^[\s*_]*(?:(?:ответ|решение)\s+)?${word}а?(?:\s+\d{1,2}\.\d{1,2}(?:\.\d{2,4})?)?[\s*_]*:[\s*_]*([\s\S]*)$`,
      "i",
    );
    const match = body.match(pattern);
    if (!match) continue;
    return { role: role.trim().toLowerCase(), text: match[1]!.trim() };
  }
  return null;
}

// The first sentence of an answer: up to the first «.», «!», «?», «…» before a space, or the first
// line («28.12», «19:00» do not end it).
function firstSentence(text: string): string {
  return text.split(/\r?\n/)[0]!.split(/[.!?…](?=\s|$)/)[0]!;
}

// «к владельцу», «несу директору», «в пачку …» at the start; further on in the first sentence too,
// unless it is negated: «в пачку не несу», «не к владельцу».
const PASS_UP_START = /^(?:к|несу|несём|несем|передаю|передаём|передаем|отдаю|поднимаю|вопрос)\s+(?:владельцу|директору|продакту)(?![а-яё])|^в\s+пачк[уе](?![а-яё])/i;
const PASS_UP_INSIDE = /(?<![а-яё])(?:в\s+пачк[уе]|(?:к|несу|несём|несем|передаю|передаём|передаем|отдаю|поднимаю)\s+(?:владельцу|директору))(?![а-яё])/gi;

// Anywhere in the comment, the role says the question still waits for the owner (PLG-204, PLG-171
// 29.12: «Директор: принял уточнение продакта — в пачке 29.12 … Метка question остаётся до ответа
// владельца.» sent the task to Todo and an executor started with no «да»): «question остаётся /
// оставляю / не снимаю», «до ответа владельца», «ждёт ответа владельца» — unless negated («не ждёт
// владельца»).
const WAITS_FOR_OWNER = /(?<![а-яёa-z])(?:[`«"]?question[`»"]?\s+(?:остаётся|остается|оставляю|оставлена|оставлен|не\s+снимаю|не\s+снята)|до\s+ответа\s+владельца|(?:жду|ждёт|ждет|ждём|ждем|ожидаю|ожидает|ожидаем)\s+(?:ответа\s+|решения\s+|«?да»?\s+)?(?:от\s+)?владельца)(?![а-яё])/gi;

function waitsForOwner(text: string): boolean {
  for (const match of text.matchAll(WAITS_FOR_OWNER)) {
    if (/(?<![а-яё])не\s+$/i.test(text.slice(0, match.index ?? 0))) continue;
    return true;
  }
  return false;
}

function passesUp(text: string): boolean {
  if (PASS_UP_START.test(text) || waitsForOwner(text)) return true;
  const sentence = firstSentence(text);
  for (const match of sentence.matchAll(PASS_UP_INSIDE)) {
    const at = match.index ?? 0;
    const before = sentence.slice(0, at);
    const after = sentence.slice(at + match[0].length);
    if (/(?<![а-яё])не\s+$/i.test(before) || /^\s+(?:владельцу\s+|директору\s+)?(?:не|нет)(?![а-яё])/i.test(after)) continue;
    return true;
  }
  return false;
}

// An epic plan item in the owner's zone (owner-zones): a line of the plan that mentions «зона
// владельца». The lead marks such items in the plan (ahq-product). Not an item (PLG-132, PLG-50
// 28.12: the director's «да» was refused twice over lines like these):
// - lines outside the «План» section (its subsections included): «Журнал решений», «Что решить»,
//   «Зачем»… Without a «План» heading — the whole description but «Журнал решений» and «Что решить»;
// - a decisions-journal line («- 2026-12-28 · …»), wherever it stands;
// - a mention that says there is none: «Зона владельца: нет», «Зона владельца — нет, …», «новых
//   пунктов зоны владельца в правке нет», «в зону владельца не идёт»;
// - a line that says the owner has answered already: «владелец ответил / одобрил / утвердил»,
//   «одобрено владельцем», «повторно не нести».
export function planOwnerZone(description: string): string[] {
  return planLines(description)
    .map((line) => line.trim())
    .filter((line) => ownerZoneMentioned(line) && !JOURNAL_LINE.test(line) && !OWNER_ANSWERED.test(line));
}

// The line that holds a sub-task for the owner (PLG-153, design §16.2): a standalone line of the
// description «Зона владельца: п. N — что решает владелец» (also «Зона владельца: да — п. N …»,
// bold allowed). Returns the item («п. 5 — список на удаление»), the «да —» dropped. Not a hold:
// «Зона владельца: нет …», «не …», a line saying the owner has answered («одобрено владельцем
// 29.12»), an empty one, «Зона владельца, через директора — …» (no colon right after the words),
// lines in fenced code. The first holding line counts.
export function ownerZoneHeldLine(description: string | null | undefined): string | null {
  let fence: string | null = null;
  for (const line of (description ?? "").split(/\r?\n/)) {
    const marker = line.trim().match(/^(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1]![0]!;
      else if (marker[1]![0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const match = OWNER_ZONE_LINE.exec(line);
    if (!match) continue;
    const item = match[1]!.replace(/^да(?![а-яё])[\s*_]*(?:[—–:-][\s*_]*)?/i, "").trim();
    if (!item || /^(?:нет|не)(?![а-яё])/i.test(item) || OWNER_ANSWERED.test(item)) continue;
    return item;
  }
  return null;
}

const OWNER_ZONE_LINE = /^[\s>*_-]*зона\s+владельца[*_\s]*:[\s*_]*(.*?)[\s*_]*$/i;

const HEADING = /^[\s>]*(#{1,6})\s+[*_]*(.*?)[*_\s]*$/;
const PLAN_HEADING = /^план(?![а-яё])/i;
const NOT_PLAN_HEADING = /^(?:журнал(?![а-яё])|что\s+решить)/i;
// «- 2026-12-28 · …», «28.12 · …» — a line of the decisions journal (ahq-product).
const JOURNAL_LINE = /^[-*•+\s]*(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}(?:\.\d{2,4})?)(?:\s+\d{1,2}:\d{2})?[\s*_]*·/;
const OWNER_ANSWERED =
  /владел(?:ец|ьца)\s+(?:уже\s+|сам\s+)?(?:ответил|одобрил|утвердил|согласовал|принял|сказал\s+[«"“]?да)|(?:одобрен[аоы]?|утвержд[её]н[аоы]?|согласован[аоы]?|принят[аоы]?)\s+владельцем|повторно\s+(?:ему\s+|владельцу\s+)?не\s+(?:нести|несу|несём|несем|идёт|идет|идут|нужно)/i;
const ZONE_WORDS = /зон[аеуы]\s+владельца/gi;
const ZONE_NONE_AFTER =
  /^зон[аеуы]\s+владельца(?:\s+(?:[а-яё]+|в\s+[а-яё]+)){0,3}?[\s*_]*(?:[:—–-][\s*_]*)?(?:нет|не\s+(?:затронута|затрагивается|требуется|нужна|нужен|идёт|идет|входит|попадает|касается))(?![а-яё])|^зон[аеуы]\s+владельца[\s*_]*:[\s*_]*[—–-]?[\s.*_]*$/i;
const ZONE_NONE_BEFORE = /(?:без|нет)\s+(?:(?:новых\s+)?пунктов\s+)?$/i;

function ownerZoneMentioned(line: string): boolean {
  for (const match of line.matchAll(ZONE_WORDS)) {
    const at = match.index ?? 0;
    if (ZONE_NONE_AFTER.test(line.slice(at)) || ZONE_NONE_BEFORE.test(line.slice(0, at))) continue;
    return true;
  }
  return false;
}

// The lines of the «План» section(s) — up to the next heading of the same or a higher level.
function planLines(description: string): string[] {
  const lines = description.split(/\r?\n/);
  const heads = lines.map((line) => HEADING.exec(line)).map((m) => (m ? { level: m[1]!.length, title: m[2]!.trim() } : null));
  const out: string[] = [];
  let inPlan: number | null = null;
  let sawPlan = false;
  for (let i = 0; i < lines.length; i++) {
    const head = heads[i];
    if (head) {
      if (inPlan !== null && head.level <= inPlan) inPlan = null;
      if (inPlan === null && PLAN_HEADING.test(head.title)) {
        inPlan = head.level;
        sawPlan = true;
      }
      continue;
    }
    if (inPlan !== null) out.push(lines[i]!);
  }
  if (sawPlan) return out;
  // No «План» heading: everything but the journal and «Что решить».
  const rest: string[] = [];
  let skip: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const head = heads[i];
    if (head) {
      if (skip !== null && head.level <= skip) skip = null;
      if (skip === null && NOT_PLAN_HEADING.test(head.title)) skip = head.level;
      continue;
    }
    if (skip === null) rest.push(lines[i]!);
  }
  return rest;
}

// «К директору: …» — the product passes a question up (ahq-product); the code notifies the director.
export function toDirector(body: string): string | null {
  const match = body.match(/^[\s*_]*(?:продакт(?:\s+\d{1,2}\.\d{1,2}(?:\.\d{2,4})?)?[\s*_]*:[\s*_]*)?к\s+директору[\s*_]*:[\s*_]*([\s\S]*)$/i);
  return match ? match[1]!.trim() : null;
}

// «К директору: срочно …» — the product passes an urgent case up (ahq-product, PLG-57): the code
// starts the director at once. Returns the text after «срочно», or null.
export function urgentToDirector(body: string): string | null {
  const text = toDirector(body);
  if (text === null) return null;
  const match = /^[\s*_]*срочно(?![а-яё])[\s*_.,:;!—–-]*([\s\S]*)$/i.exec(text);
  return match ? match[1]!.trim() : null;
}

export interface UrgentPromptInput {
  chain: string;
  skill: string;
  prefix: string;
  key: string;
  title: string;
  status: string;
  // The «Срочно:» comment from below, and the product's «К директору: срочно …» for the director.
  raised: string;
  passedUp?: string | null;
}

// The product woken by «Срочно:» + urgent (PLG-57): «срочное снизу KEY», at once, not on a pass.
export function urgentProductInstructions(input: UrgentPromptInput): string {
  return [
    `Ты — продакт ${input.prefix}, срочное снизу ${input.key}. Работай по навыку \`${input.skill}\` (абзац «Срочное снизу»). Эстафета «${input.chain}» разбудила тебя сразу.`,
    `### ${input.key} · ${input.status} · ${input.title}\n${input.raised}`,
    [
      "Одно из двух:",
      `- цели направления и твои полномочия позволяют решить (откат выкладки, пауза задачи, ответ по обратимому) — реши, комментарий в ${input.key}, который начинается с «Продакт:», затем \`paseo-tasks update ${input.key} --remove-label urgent\`;`,
      `- нет (деньги, публичное, необратимое, между направлениями) — комментарий в ${input.key}, который начинается с «К директору: срочно» — суть, что уже сделано, твоя рекомендация; метку urgent оставь. Код сразу разбудит директора.`,
      "Владельцу не пиши: ему пишет только директор. Код задач не пиши, других агентов не запускай, к задачам не прикрепляйся: сессию уже привязала эстафета. Закончи ход, когда ответил.",
    ].join("\n"),
  ].join("\n\n");
}

// The director woken by the product's «К директору: срочно» (PLG-57): «срочное KEY».
export function urgentDirectorInstructions(input: UrgentPromptInput & { why: string }): string {
  return [
    `Ты — директор компании Auterva, срочное ${input.key}. Работай по навыку \`ahq-director\` (раздел «Срочное (вне расписания)»). Эстафета «${input.chain}» разбудила тебя сразу: ${input.why}.`,
    `### ${input.key} · ${input.status} · ${input.title} (направление ${input.prefix})\nСнизу: ${input.raised}${input.passedUp ? `\n\nПродакт: ${input.passedUp}` : ""}`,
    [
      `Реши, если это в твоих полномочиях: комментарий в ${input.key}, который начинается с «Директор:», затем \`paseo-tasks update ${input.key} --remove-label urgent\`.`,
      `Иначе — сразу владельцу по навыку \`ahq-notify-owner\`: \`paseo-telegram send --urgent ${input.key} "…"\` одной фразой (что случилось, что сделано, что решить) и комментарий в ${input.key}, что ушло владельцу. Ты — единственный, кто пишет владельцу.`,
      "Код задач не пиши, других агентов не запускай, к задачам не прикрепляйся: сессию уже привязала эстафета. Закончи ход, когда решил или написал владельцу.",
    ].join("\n"),
  ].join("\n\n");
}

export interface ApprovePromptInput {
  chain: string;
  prefix: string;
  key: string;
  title: string;
  status: string;
  // What the case is: the reviewer's verdict «приёмка владельца», the epic plan, the lead's question.
  what: string;
  // The text to read: the reviewer's verdict, the lead's question; null — read the task.
  detail: string | null;
  epic: boolean;
}

// The director woken by an acceptance (PLG-300, owner 01.01.2027): at once, not on its scheduled pass.
export function approveDirectorInstructions(input: ApprovePromptInput): string {
  const yes = input.epic ? `«Директор: да» в ${input.key} одобряет${input.status === "In Review" ? " план" : " эпик"}, «Директор: …» — правки ведущему` : `«Директор: да» и \`paseo-tasks update ${input.key} --status done --remove-label approve\` — принято, «Директор: вернуть — …» — на доработку`;
  return [
    `Ты — директор компании Auterva. Приёмка ${input.key}: реши по навыку \`ahq-director\` — своё реши, приёмку владельца отправь сразу. Эстафета «${input.chain}» разбудила тебя сразу, не дожидаясь прохода по расписанию: ${input.what}.`,
    `### ${input.key} · ${input.status} · ${input.title} (направление ${input.prefix})${input.detail ? `\n${input.detail}` : ""}`,
    [
      `Своё (план эпика, приёмка пользовательского после проверяющего и QA — \`company/authority.md\`): комментарий в ${input.key}, который начинается с «Директор:»: ${yes}.`,
      `Приёмка владельца («посмотри и одобри»: экраны, витрина, страница, знак, сборка-кандидат) — сразу владельцу одним сообщением по навыку \`ahq-notify-owner\` («Приёмка владельца»): что смотреть и что решить, вложения задачи, ссылка на сборку, кнопки; затем в ${input.key} «Директор: приёмка ушла владельцу DD.MM HH:MM», метку approve оставь до ответа. Материалов в задаче нет — «Директор: вернуть — положить в задачу, что смотреть владельцу».`,
      "Код задач не пиши, других агентов не запускай, к задачам не прикрепляйся: сессию уже привязала эстафета. Закончи ход, когда решил или отправил владельцу.",
    ].join("\n"),
  ].join("\n\n");
}

export interface ProductPromptInput {
  chain: string;
  skill: string;
  prefix: string;
  questions: readonly { key: string; title: string; status: string; question: string }[];
}

// The product of a direction woken by questions from below (PLG-49, owner 2026-12-27).
export function productInstructions(input: ProductPromptInput): string {
  return [
    `Ты — продакт ${input.prefix}, разбери вопросы снизу. Работай по навыку \`${input.skill}\` (раздел «Вопросы снизу»). Эстафета «${input.chain}».`,
    `Вопросы исполнителей и проверяющих проекта ${input.prefix}:\n${input.questions.map((q) => `### ${q.key} · ${q.status} · ${q.title}\n${q.question}`).join("\n\n")}`,
    [
      "По каждому вопросу — одно из двух:",
      "- решаешь сам (продуктовое и обратимое): комментарий в той задаче, который начинается с «Продакт:», затем `paseo-tasks update KEY --status todo --remove-label question`;",
      "- не твоё (между направлениями, приоритеты компании, зона владельца): комментарий в той задаче, который начинается с «К директору:» — что решить, варианты, твоя рекомендация; метку question оставь, статус не меняй. Код передаст вопрос директору.",
      "Код задач не пиши, других агентов не запускай, к задачам не прикрепляйся: сессию уже привязала эстафета. Закончи ход, когда ответил на все вопросы.",
    ].join("\n"),
  ].join("\n\n");
}

export interface LeadPromptInput {
  chain: string;
  skill: string;
  prefix: string;
  key: string;
  title: string;
  phase: LeadPhase;
  // After slicing (PLG-158): what the epic owes the lead.
  items?: readonly LeadItem[];
  // A new session after an earlier lead of the running phase (replaced, closed by its owner, failed).
  successor?: boolean;
  // The same session goes on: a short prompt, the head and the rules are already in its context.
  continued?: boolean;
  // wrap: how many turns the session made, and the limit.
  turns?: number;
  maxTurns?: number;
}

const short = (text: string, max = 1500) => (text.length > max ? `${text.slice(0, max)}…` : text);

// One line per item the lead is owed (PLG-158, design §16.3–§16.4).
export function leadItemLines(items: readonly LeadItem[]): string[] {
  return items.map((item) => {
    if (item.kind === "question") {
      return `- ${item.fresh ? "Вопрос" : "Ещё без ответа — вопрос"} из ${item.key} (комментарий ${item.commentId}): «${short(item.text)}». Ответь комментарием в ${item.key}, который начинается с «Ведущий:», с \`--notify\` (\`paseo-tasks comment ${item.key} --notify --body "Ведущий: …"\`) — ответ дойдёт до того, кто спросил. Решить не можешь — вопрос выше комментарием «Вопрос:» в эпике и метка question на эпике, а в ${item.key} — «Ведущий: вопрос ушёл выше — пока <что делать без ответа: временное решение или „эту часть отложи, остальное сдай“>» с \`--notify\`: это тоже ответ, \`ask-lead\` снимется, и исполнитель продолжит по «пока», а не будет ждать. Ответ выше придёт тебе ходом — тогда допиши его в ${item.key}, а если часть отложена и подзадача уже закрыта, — подзадача-продолжение.`;
    }
    if (item.kind === "verdict") {
      return `- Вердикт проверяющего по ${item.key}: ${VERDICT_WORDS[item.verdict]}${item.detail ? ` (${item.detail})` : ""}${item.commentId ? `, комментарий ${item.commentId}` : ""}. Строка в журнал решений (дата, ${item.key}, итог). Выяснилось новое — подзадача-продолжение; меняется сам план — новое одобрение.`;
    }
    return `- Ответ на твой «Вопрос:» в эпике (${item.who}${item.commentId ? `, комментарий ${item.commentId}` : ""}): «${short(item.text)}». Действуй по нему, строка в журнал решений.`;
  });
}

// The lead of an epic (PLG-85, design §16): the product of the epic's project, one turn per step.
// "plan" — the plan for approval (from Todo, or again after remarks); "slice" — the approved plan
// cut into sub-tasks; after slicing (PLG-158) "run" — questions, verdicts, answers; "final" — all
// sub-tasks closed; "wrap" — the journal before the session is replaced. The epic's description is
// the lead's memory between sessions; in the running phase one session goes on up to lead.maxTurns turns.
export function leadInstructions(input: LeadPromptInput): string {
  const head = `Ты — ведущий эпика ${input.key} «${input.title}» (продакт ${input.prefix}). Работай по навыку \`${input.skill}\` (раздел «Режим „ведущий эпика“»). Эстафета «${input.chain}».`;
  const successor = input.successor ? `Ты новый ведущий эпика ${input.key}: прежний ведущий заменён или его сессия закрыта. План и журнал решений — в описании эпика (\`paseo-tasks show ${input.key}\`), неотвеченное — ниже.` : null;
  const items = leadItemLines(input.items ?? []);
  const escalate = `Без решения выше — комментарий в эпике, который начинается с «Вопрос:», и \`paseo-tasks update ${input.key} --add-label question\`; статус эпика не меняй. Ответ вернёт тебя в эпик.`;
  let step: string[];
  if (input.phase === "plan") {
    step = [
      "Шаг: план. Прочитай эпик целиком (описание и комментарии: если там правки к плану — переделай план по ним; если там ответ на прежний «Вопрос:» — пиши план с ним).",
      `В описание эпика (\`paseo-tasks update ${input.key} --description-file …\`, прежний текст сохрани) — разделы «План» (подзадачи, порядок, «Готово, когда» каждой, нужна ли финальная проверка) и «Журнал решений». Пункты зоны владельца (ahq-owner-zones) пометь в разделе «План» словами «зона владельца» и последней строкой плана — «Зона владельца: да — п. N, что решает владелец»: план они не держат, каждый ждёт «да» владельца своей подзадачей; нет таких или владелец уже ответил на них — строка «Зона владельца: нет» (ответ владельца — отдельной строкой, без этих слов). Журнал решений код не читает. Техническую сторону сверяй по навыку \`ahq-architect\`.`,
      `Затем \`paseo-tasks update ${input.key} --status in_review\`: код поставит approve и передаст план директору — план утверждает он, и с пунктами зоны владельца. Подзадачи до одобрения не заводи.`,
      `Без решения выше план не написать — комментарий в эпике, который начинается с «Вопрос:», и \`paseo-tasks update ${input.key} --add-label question\`; статус не меняй. Ответ вернёт тебя на этот шаг.`,
    ];
  } else if (input.phase === "slice") {
    step = [
      "Шаг: нарезка. План одобрен (комментарий «Эстафета: план одобрен» в эпике).",
      `Строка в журнал решений, затем подзадачи по плану: \`paseo-tasks create --parent ${input.key} --project ${input.prefix} --label task\` (или bug), в описании каждой — «## Готово, когда» из плана. Первые шаги — \`--status todo\`, ждущие другую подзадачу — \`create\` и сразу \`paseo-tasks block НОВАЯ --by KEY --reason "…"\`.`,
      "Подзадача с пунктом зоны владельца — обычная, в Todo, а в её описании отдельной строкой «Зона владельца: п. N — что решает владелец» (одной фразой): исполнителю её не выдадут до «да» владельца в ней, вопрос директору уйдёт сам; остальные подзадачи идут сразу. Владелец ответил не «да» — поправь подзадачу (строка «Зона владельца: нет — …» выпустит её в очередь) или отмени.",
      `Подзадачи, уже заведённые у эпика (раздел подзадач в \`paseo-tasks show ${input.key}\`), заново не заводи — дорежь только недостающие: ты мог вернуться в нарезку после ответа на свой «Вопрос:».`,
      "Раздел «План» не меняй: новый план — новое одобрение. Эпик оставь In Progress.",
      `Без решения выше нарезать нельзя — комментарий в эпике, который начинается с «Вопрос:», и \`paseo-tasks update ${input.key} --add-label question\`; статус не меняй. Ответ на прежний «Вопрос:» — в комментариях эпика, учти его.`,
    ];
  } else if (input.phase === "run") {
    step = [
      "Шаг: ход эпика. Подзадачи идут через очередь эстафеты, их принимает проверяющий — ты в приёмке не участвуешь. Пришло:",
      items.length > 0 ? items.join("\n") : "- (пусто — прочитай эпик и подзадачи, проверь, не ждёт ли кто тебя)",
      escalate,
      "Эпик оставь In Progress, раздел «План» не меняй.",
    ];
  } else if (input.phase === "final") {
    step = [
      `Шаг: финал. Все подзадачи эпика закрыты (Done или Canceled, \`paseo-tasks show ${input.key}\`).${items.length > 0 ? " Ещё пришло:" : ""}`,
      ...(items.length > 0 ? [items.join("\n")] : []),
      `План требует «Проверку эпика», а её ещё нет — заведи подзадачу \`paseo-tasks create --parent ${input.key} --project ${input.prefix} --label task --status todo --title "Проверка эпика: …"\` с «## Готово, когда» по плану и закончи ход: тяжёлую проверку (сборка, сквозные тесты) делает исполнитель через очередь, эстафета вернёт тебя на итог, когда она закроется.`,
      `Иначе (проверка не нужна или уже прошла) — итог комментарием в эпике: что сделано, что нет, ветки и задачи; строка в журнал решений; \`paseo-tasks update ${input.key} --status done\`. Итог в зоне владельца (ahq-owner-zones) — не Done, а комментарий «Вопрос: директору — приёмка эпика: …» в эпике и метка question; статус не меняй.`,
    ];
  } else {
    step = [
      `Шаг: замена ведущего. Ты сделал ${input.turns ?? "?"} ходов${input.maxTurns ? ` (предел ${input.maxTurns})` : ""}: эстафета заменяет ведущего, чтобы не переполнять контекст. Допиши журнал решений в описании эпика — всё, что решил и не записал (строка с датой и ключом подзадачи), — и закончи ход. Новых действий не начинай: следующее событие эпика получит новый ведущий с описанием эпика.`,
    ];
  }
  const tail = "Код задач не пиши, других агентов не запускай, к задачам не прикрепляйся: сессию уже привязала эстафета. Закончи ход, когда шаг сделан.";
  if (input.continued) return [`Эпик ${input.key}, эстафета «${input.chain}».`, step.join("\n"), "Закончи ход, когда сделано."].join("\n\n");
  return [head, ...(successor ? [successor] : []), step.join("\n"), tail].join("\n\n");
}

// The executor or the reviewer waits for its lead longer than askLeadHoldMinutes (PLG-158, §16.3 п. 4).
export function askLeadHoldText(minutes: number): string {
  return `Эстафета: ответа ведущего пока нет (ждёшь дольше ${minutes} мин). Напиши отчёт комментарием в задаче: что успел, ветка и коммит, что осталось и какой ответ нужен — и закончи ход; статус и метку ask-lead не меняй. Ответ ведущего получит новый исполнитель в том же рабочем месте и ветке.`;
}

// The lead answered, but the executor's session did not take a turn (no --notify, PLG-158).
export function leadAnswerText(key: string, answer: { id: string; body: string }): string {
  return `Эстафета: ведущий эпика ответил в ${key} (комментарий ${answer.id}): ${short(answer.body, 3000)}\n\nПродолжай работу по задаче с этим ответом.`;
}

// «Ведущему:» + ask-lead on a task that has no epic led by the relay.
export const ASK_LEAD_NO_EPIC =
  "Эстафета: «Ведущему:» и метка ask-lead — только в подзадаче эпика, а у этой задачи эпика в работе нет. Спроси по лестнице: комментарий «Вопрос: <кому> — …», метка question, статус On Hold (навык исполнителя); ask-lead сними.";

// What else woke the handoff besides reports and refill (PLG-66): a launch with no reason in the
// feed can not be told from a wasted one. A retry says so in its preset reason.
export function handoffWakeText(action: { planChanged?: boolean; inbox?: string[]; ownerReplies?: string[]}): string {
  const parts = [
    action.planChanged ? "план изменился" : null,
    action.inbox && action.inbox.length > 0 ? `входящие: ${action.inbox.length}` : null,
    action.ownerReplies && action.ownerReplies.length > 0 ? `ответ владельца: ${action.ownerReplies.length}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}
