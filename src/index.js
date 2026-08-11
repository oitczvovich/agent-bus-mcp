#!/usr/bin/env node
// agent-bus MCP server — тонкая обёртка над ~/.claude/dev-config/scripts/agent-msg.sh.
// Логика подписи (HMAC), хранения сообщений и иерархии ролей остаётся в bash-скрипте —
// сервер только даёт к ней доступ по MCP-протоколу вместо CLI, чтобы подключался
// любой MCP-совместимый клиент (не только Claude Code).
//
// Identity привязана к процессу сервера, не к параметру tool-вызова: см. README.md
// "Identity binding" — так подмена --from невозможна на уровне схемы, не только проверкой.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { z } from "zod";

const IDENTITY = process.env.AGENT_MSG_AS || process.env.ASTRA_AGENT_NAME || "";
if (!IDENTITY) {
  console.error(
    "agent-bus-mcp: AGENT_MSG_AS не задан в env сервера. " +
      "Это личность агента для bus — задай её в .mcp.json (env.AGENT_MSG_AS), " +
      "иначе send/inbox/wait работать не могут."
  );
  process.exit(1);
}

const SCRIPT = process.env.AGENT_BUS_SCRIPT || path.join(os.homedir(), ".claude/dev-config/scripts/agent-msg.sh");
const PROJECT_DIR = process.env.AGENT_BUS_PROJECT_DIR || process.cwd();
const ADMIN_NAMES = (process.env.AGENT_BUS_ADMIN_NAMES || "conductor,user")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const IS_ADMIN = ADMIN_NAMES.includes(IDENTITY);

// Резолв bus-директории делается ОДИН раз и здесь; в bash он передаётся готовым через
// AGENT_MSG_BUS. Иначе резолвов два (JS в bus_wait, bash во всех остальных tools), они
// расходятся на симлинках, и никто из них не старший.
async function resolveBusDir() {
  if (process.env.AGENT_MSG_BUS) return process.env.AGENT_MSG_BUS;
  if (process.env.ASTRA_AGENT_BUS) return process.env.ASTRA_AGENT_BUS;
  let projectRoot = PROJECT_DIR;
  try {
    const gitCommonDir = await new Promise((resolve, reject) => {
      execFile("git", ["rev-parse", "--git-common-dir"], { cwd: PROJECT_DIR }, (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout.trim());
      });
    });
    const absGitDir = await realpath(path.resolve(PROJECT_DIR, gitCommonDir));
    projectRoot = path.dirname(absGitDir);
  } catch {
    // не git-репо — как и bash-скрипт, откатываемся на PWD
  }
  return path.join(os.homedir(), ".claude/projects", slugify(projectRoot), "agent-bus");
}

const BUS_DIR = await resolveBusDir();
const MESSAGES_DIR = path.join(BUS_DIR, "messages");

// Fail-closed. agent-msg.sh делает `mkdir -p` безусловно, поэтому неверно
// зарезолвленный путь не даёт ошибки — он молча заводит ВТОРУЮ шину, и все команды
// возвращают 0. Так уже случилось: ~/.claude/projects/-tmp/agent-bus содержит семь
// сообщений переклички от 26.07, которых никто не получил.
const existed = await stat(MESSAGES_DIR).then(
  (s) => s.isDirectory(),
  () => false
);
if (!existed && process.env.AGENT_BUS_ALLOW_CREATE !== "1") {
  console.error(
    `agent-bus-mcp: шины по адресу ${BUS_DIR} не существует.\n` +
      `  Вероятная причина: AGENT_BUS_PROJECT_DIR не задан и взят cwd сервера (${PROJECT_DIR}).\n` +
      `  Задай AGENT_BUS_PROJECT_DIR = корень проекта, чей bus нужен.\n` +
      `  Если шину действительно надо завести здесь — AGENT_BUS_ALLOW_CREATE=1.`
  );
  process.exit(1);
}

const seen = new Set(await listInboxFiles(MESSAGES_DIR));

function runScript(args, stdinBody) {
  return new Promise((resolve) => {
    const child = execFile(
      "bash",
      [SCRIPT, ...args],
      {
        cwd: PROJECT_DIR,
        env: { ...process.env, AGENT_MSG_BUS: BUS_DIR },
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr });
      }
    );
    child.stdin.end(stdinBody ?? "");
  });
}

function textResult(stdout, stderr, code) {
  const parts = [];
  // Предупреждение о подписи идёт ПЕРЕД текстом: agent-msg.sh пишет его в stderr и
  // завершается кодом 0, поэтому в хвосте его прочтут уже после подменённого тела.
  const badSignature = /ПОДПИСЬ НЕ СХОДИТСЯ/.test(stderr || "");
  if (badSignature) parts.push(stderr.trimEnd());
  if (stdout) parts.push(stdout.trimEnd());
  if (stderr && !badSignature) parts.push(`[stderr]\n${stderr.trimEnd()}`);
  return {
    content: [{ type: "text", text: parts.join("\n\n") || "(empty)" }],
    isError: code !== 0 || badSignature,
  };
}

// --- bus_wait: native JS polling, замена бесконечного `agent-msg watch`. ---------
// watch в CLI — process, живущий вечно и печатающий строки по мере появления сообщений
// (пуш через Monitor). Tool-вызов MCP так не может — bus_wait ограничен по времени:
// ждёт новое сообщение до timeout_sec, затем возвращает найденное (или пусто).
// Baseline (что уже "видели") хранится в памяти сервера per-identity между вызовами —
// переживает вызовы, но не рестарт процесса (как и watch не переживает рестарт сессии).

function slugify(p) {
  return "-" + p.replace(/^\//, "").replace(/[/_.]/g, "-");
}

async function listInboxFiles(messagesDir) {
  try {
    const files = await readdir(messagesDir);
    return files.filter((f) => f.endsWith(".md") && f.includes(`_to_${IDENTITY}_`));
  } catch {
    return [];
  }
}

async function parseFrontmatter(messagesDir, filename) {
  const text = await readFile(path.join(messagesDir, filename), "utf8").catch(() => "");
  const get = (key) => {
    const m = text.match(new RegExp(`^${key}: (.*)$`, "m"));
    return m ? m[1] : "";
  };
  return {
    id: filename.replace(/\.md$/, ""),
    from: get("from"),
    subject: get("subject"),
    requires_approval: get("requires_approval") === "true",
  };
}

const server = new McpServer({ name: "agent-bus-mcp", version: "0.1.0" });

// Опечатка в имени получателя ничем не наказывается: agent-msg.sh пишет файл с любым
// `--to`, возвращает 0, и сообщение лежит в шине, пока адресат не заглянет в неё под тем
// самым опечатанным именем. Известные имена — ключи отправителей и реестр ротации.
async function knownNames() {
  const keysDir = process.env.AGENT_MSG_KEYS || path.join(os.homedir(), ".claude/agent-keys");
  const names = new Set(ADMIN_NAMES);
  for (const [dir, suffix] of [
    [keysDir, ".key"],
    [path.join(BUS_DIR, "agents"), ".json"],
  ]) {
    const files = await readdir(dir).catch(() => []);
    files.filter((f) => f.endsWith(suffix)).forEach((f) => names.add(f.slice(0, -suffix.length)));
  }
  return names;
}

server.tool(
  "bus_send",
  "Отправить сообщение другому агенту через file-bus. from = identity этого сервера, подделать нельзя.",
  {
    to: z.string().describe("Имя агента-получателя (conductor, sub-orch-имя, user)"),
    subject: z.string().describe("Тема сообщения — короткая, попадёт в id файла"),
    body: z.string().describe("Текст сообщения"),
    approve: z.boolean().optional().describe("Пометить как требующее approval оператора"),
    reply_to: z.string().optional().describe("id сообщения, на которое отвечаем"),
    force: z.boolean().optional().describe("Отправить получателю, которого нет среди известных имён"),
  },
  async ({ to, subject, body, approve, reply_to, force }) => {
    if (!force) {
      const known = await knownNames();
      if (!known.has(to)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `получатель '${to}' не встречается ни среди ключей отправителей, ни в реестре ротации.\n` +
                `Известные: ${[...known].sort().join(", ")}\n` +
                `Если имя новое и верное — повтори с force=true.`,
            },
          ],
        };
      }
    }
    const args = ["send", `--to=${to}`];
    if (approve) args.push("--approve");
    if (reply_to) args.push(`--reply-to=${reply_to}`);
    args.push(subject);
    const { stdout, stderr, code } = await runScript(args, body);
    return textResult(stdout, stderr, code);
  }
);

server.tool(
  "bus_inbox",
  "Показать входящие этого агента (или все сообщения, если all=true).",
  { all: z.boolean().optional() },
  async ({ all }) => {
    const args = ["inbox", `--as=${IDENTITY}`];
    if (all) args.push("--all");
    const { stdout, stderr, code } = await runScript(args);
    return textResult(stdout, stderr, code);
  }
);

server.tool(
  "bus_read",
  "Прочитать сообщение по id, опционально сразу заархивировать. Возвращает статус подписи в тексте.",
  {
    id: z.string(),
    archive: z.boolean().optional(),
  },
  async ({ id, archive }) => {
    const args = ["read", id];
    if (archive) args.push("--archive");
    const { stdout, stderr, code } = await runScript(args);
    return textResult(stdout, stderr, code);
  }
);

server.tool(
  "bus_archive",
  "Заархивировать сообщение по id без чтения.",
  { id: z.string() },
  async ({ id }) => {
    const { stdout, stderr, code } = await runScript(["archive", id]);
    return textResult(stdout, stderr, code);
  }
);

server.tool(
  "bus_log",
  "Общий поток сообщений (active + archived), с фильтрами. Read-only, не требует identity-прав.",
  {
    tail: z.number().int().positive().max(500).optional(),
    from_filter: z.string().optional(),
    to_filter: z.string().optional(),
  },
  async ({ tail, from_filter, to_filter }) => {
    const args = ["log", `--tail=${tail ?? 20}`];
    if (from_filter) args.push(`--from=${from_filter}`);
    if (to_filter) args.push(`--to=${to_filter}`);
    const { stdout, stderr, code } = await runScript(args);
    return textResult(stdout, stderr, code);
  }
);

server.tool(
  "bus_pending_approval",
  "Список сообщений, помеченных --approve. Доступно только conductor/user (см. AGENT_BUS_ADMIN_NAMES).",
  {},
  async () => {
    if (!IS_ADMIN) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `identity '${IDENTITY}' не в admin-списке (${ADMIN_NAMES.join(", ")}) — approval-очередь не для sub-orch'ей.`,
          },
        ],
      };
    }
    const { stdout, stderr, code } = await runScript(["pending-approval"]);
    return textResult(stdout, stderr, code);
  }
);

server.tool(
  "bus_verify",
  "Проверить HMAC-подпись одного сообщения (id) или всего bus'а целиком (без id).",
  { id: z.string().optional() },
  async ({ id }) => {
    const args = ["verify"];
    if (id) args.push(id);
    const { stdout, stderr, code } = await runScript(args);
    return textResult(stdout, stderr, code);
  }
);

server.tool(
  "bus_wait",
  "Блокирующее ожидание новых входящих (замена бесконечного `agent-msg watch` для MCP tool-call). " +
    "Возвращает новые сообщения, появившиеся после предыдущего bus_wait (или после старта сервера — на первый вызов), " +
    "либо пусто по истечении timeout_sec.",
  {
    timeout_sec: z.number().int().min(5).max(300).optional().describe("По умолчанию 60, максимум 300"),
    include_existing: z
      .boolean()
      .optional()
      .describe("Выдать и то, что уже лежало в inbox к старту сервера (как --include-existing у CLI watch)"),
  },
  async ({ timeout_sec, include_existing }) => {
    const timeout = (timeout_sec ?? 60) * 1000;
    const pollMs = 2000;
    const deadline = Date.now() + timeout;

    // Курсор снят при СТАРТЕ сервера, а не при первом вызове: иначе всё, что пришло
    // между стартом и первым bus_wait, попадает в baseline и не выдаётся никогда.
    if (include_existing) seen.clear();

    while (Date.now() < deadline) {
      const current = await listInboxFiles(MESSAGES_DIR);
      const fresh = current.filter((f) => !seen.has(f));
      if (fresh.length > 0) {
        fresh.forEach((f) => seen.add(f));
        const parsed = await Promise.all(fresh.map((f) => parseFrontmatter(MESSAGES_DIR, f)));
        const lines = parsed.map(
          (m) => `${m.id}\n  ← ${m.from} | ${m.subject}${m.requires_approval ? " [APPROVAL]" : ""}`
        );
        return { content: [{ type: "text", text: lines.join("\n\n") }] };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return { content: [{ type: "text", text: `(нет новых сообщений за ${timeout_sec ?? 60}s)` }] };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`agent-bus-mcp: запущен как '${IDENTITY}'${IS_ADMIN ? " (admin)" : ""}, project=${PROJECT_DIR}`);
