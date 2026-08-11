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
import { readdir, readFile } from "node:fs/promises";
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

function runScript(args, stdinBody) {
  return new Promise((resolve) => {
    const child = execFile(
      "bash",
      [SCRIPT, ...args],
      { cwd: PROJECT_DIR, env: process.env, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr });
      }
    );
    child.stdin.end(stdinBody ?? "");
  });
}

function textResult(stdout, stderr, code) {
  const parts = [];
  if (stdout) parts.push(stdout.trimEnd());
  if (stderr) parts.push(`[stderr]\n${stderr.trimEnd()}`);
  return {
    content: [{ type: "text", text: parts.join("\n\n") || "(empty)" }],
    isError: code !== 0,
  };
}

// --- bus_wait: native JS polling, замена бесконечного `agent-msg watch`. ---------
// watch в CLI — process, живущий вечно и печатающий строки по мере появления сообщений
// (пуш через Monitor). Tool-вызов MCP так не может — bus_wait ограничен по времени:
// ждёт новое сообщение до timeout_sec, затем возвращает найденное (или пусто).
// Baseline (что уже "видели") хранится в памяти сервера per-identity между вызовами —
// переживает вызовы, но не рестарт процесса (как и watch не переживает рестарт сессии).

const seenByIdentity = new Map();

function slugify(p) {
  return "-" + p.replace(/^\//, "").replace(/[/_.]/g, "-");
}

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
    const absGitDir = path.resolve(PROJECT_DIR, gitCommonDir);
    projectRoot = path.dirname(absGitDir);
  } catch {
    // не git-репо — как и bash-скрипт, откатываемся на PWD
  }
  return path.join(os.homedir(), ".claude/projects", slugify(projectRoot), "agent-bus");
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

server.tool(
  "bus_send",
  "Отправить сообщение другому агенту через file-bus. from = identity этого сервера, подделать нельзя.",
  {
    to: z.string().describe("Имя агента-получателя (conductor, sub-orch-имя, user)"),
    subject: z.string().describe("Тема сообщения — короткая, попадёт в id файла"),
    body: z.string().describe("Текст сообщения"),
    approve: z.boolean().optional().describe("Пометить как требующее approval оператора"),
    reply_to: z.string().optional().describe("id сообщения, на которое отвечаем"),
  },
  async ({ to, subject, body, approve, reply_to }) => {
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
  },
  async ({ timeout_sec }) => {
    const timeout = (timeout_sec ?? 60) * 1000;
    const busDir = await resolveBusDir();
    const messagesDir = path.join(busDir, "messages");
    const pollMs = 2000;
    const deadline = Date.now() + timeout;

    let baseline = seenByIdentity.get(IDENTITY);
    if (!baseline) {
      baseline = new Set(await listInboxFiles(messagesDir));
      seenByIdentity.set(IDENTITY, baseline);
    }

    while (Date.now() < deadline) {
      const current = await listInboxFiles(messagesDir);
      const fresh = current.filter((f) => !baseline.has(f));
      if (fresh.length > 0) {
        seenByIdentity.set(IDENTITY, new Set(current));
        const parsed = await Promise.all(fresh.map((f) => parseFrontmatter(messagesDir, f)));
        const lines = parsed.map(
          (m) => `${m.id}\n  ← ${m.from} | ${m.subject}${m.requires_approval ? " [APPROVAL]" : ""}`
        );
        return { content: [{ type: "text", text: lines.join("\n\n") }] };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    seenByIdentity.set(IDENTITY, new Set(await listInboxFiles(messagesDir)));
    return { content: [{ type: "text", text: `(нет новых сообщений за ${timeout_sec ?? 60}s)` }] };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`agent-bus-mcp: запущен как '${IDENTITY}'${IS_ADMIN ? " (admin)" : ""}, project=${PROJECT_DIR}`);
