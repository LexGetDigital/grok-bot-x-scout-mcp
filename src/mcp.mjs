/**
 * Minimal stdio JSON-RPC 2.0 MCP server (zero dependencies).
 *
 * - Reads newline-delimited JSON from process.stdin.
 * - Writes newline-delimited JSON ONLY to process.stdout.
 * - Any diagnostic logs go strictly to process.stderr.
 */

import { createInterface } from "node:readline";
import { runScout } from "./client.mjs";

const SERVER_NAME = "grok-bot-x-scout-mcp";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_SEC = 120;

const TOOLS = [
  {
    name: "x_search",
    description:
      "Search public X (Twitter) and the web via your Grok Bot Webhook Routine. " +
      "Returns a synthesized Markdown answer with cited post/web URLs.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Search query or research question" },
        timeout_sec: { type: "number", description: "Timeout in seconds (default 120)" },
        encrypt: {
          type: "boolean",
          description: "Use AES-256-GCM E2E encryption over ntfy (default true)",
        },
      },
      required: ["topic"],
    },
  },
  {
    name: "x_roundup",
    description:
      "Run your Grok Bot Webhook Routine's default configured roundup (empty topic payload).",
    inputSchema: {
      type: "object",
      properties: {
        timeout_sec: { type: "number", description: "Timeout in seconds (default 120)" },
        encrypt: {
          type: "boolean",
          description: "Use AES-256-GCM E2E encryption over ntfy (default true)",
        },
      },
    },
  },
];

/** Diagnostics must NEVER touch stdout (it would corrupt the JSON-RPC stream). */
function log(...args) {
  process.stderr.write(`[${SERVER_NAME}] ${args.join(" ")}\n`);
}

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

/** Render a scout result as Markdown with a citations section. */
export function formatScoutMarkdown(result) {
  let md = result.answer;
  if (Array.isArray(result.citations) && result.citations.length > 0) {
    md += "\n\n### Citations\n";
    result.citations.forEach((c, i) => {
      const title = c.title || c.url || `Source ${i + 1}`;
      md += `${i + 1}. [${title}](${c.url})\n`;
    });
  }
  return md;
}

async function callTool(params) {
  const name = params && typeof params.name === "string" ? params.name : "";
  const args =
    params && typeof params.arguments === "object" && params.arguments !== null
      ? params.arguments
      : {};

  const webhookUrl = process.env.GROK_BOT_WEBHOOK_URL;
  const webhookKey = process.env.GROK_BOT_WEBHOOK_KEY;
  if (!webhookUrl || !webhookKey) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Missing GROK_BOT_WEBHOOK_URL or GROK_BOT_WEBHOOK_KEY environment variable.",
        },
      ],
    };
  }

  let topic;
  if (name === "x_search") {
    topic = typeof args.topic === "string" ? args.topic : "";
    if (topic.length === 0) {
      return {
        isError: true,
        content: [{ type: "text", text: 'x_search requires a non-empty "topic" argument.' }],
      };
    }
  } else if (name === "x_roundup") {
    topic = "";
  } else {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  }

  const timeoutSec =
    typeof args.timeout_sec === "number" && Number.isFinite(args.timeout_sec) && args.timeout_sec > 0
      ? args.timeout_sec
      : DEFAULT_TIMEOUT_SEC;
  const encrypt = typeof args.encrypt === "boolean" ? args.encrypt : true;

  try {
    const result = await runScout({
      webhookUrl,
      webhookKey,
      topic,
      timeoutMs: Math.round(timeoutSec * 1000),
      encrypt,
    });
    return {
      content: [{ type: "text", text: formatScoutMarkdown(result) }],
      structuredContent: result,
    };
  } catch (err) {
    // runScout error messages never contain the webhook key.
    return {
      isError: true,
      content: [{ type: "text", text: err && err.message ? err.message : String(err) }],
    };
  }
}

async function handleMessage(msg) {
  const hasId = msg.id !== undefined;
  const id = hasId ? msg.id : null;
  const method = typeof msg.method === "string" ? msg.method : "";

  try {
    if (method === "initialize") {
      if (!hasId) return;
      sendResult(id, {
        protocolVersion: (msg.params && msg.params.protocolVersion) || DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }

    if (method === "notifications/initialized") {
      return; // notification — no response allowed
    }

    if (method === "ping") {
      if (!hasId) return;
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      if (!hasId) return;
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const result = await callTool(msg.params);
      if (!hasId) return; // tools/call is a request; never respond to notifications
      sendResult(id, result);
      return;
    }

    // Unknown method: respond with -32601 only for real requests; swallow
    // any other notification (e.g. notifications/cancelled) silently.
    if (!hasId || method.startsWith("notifications/")) return;
    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    log("internal error:", err && err.message ? err.message : String(err));
    if (!hasId) return;
    sendError(id, -32603, "Internal error");
  }
}

/**
 * Start the stdio MCP server. Resolves immediately; the process stays alive
 * on the stdin stream and exits naturally when stdin closes.
 */
export function startMcpServer() {
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
      sendError(null, -32600, "Invalid Request");
      return;
    }
    handleMessage(msg).catch((err) => {
      log("unhandled error:", err && err.message ? err.message : String(err));
    });
  });
  rl.on("close", () => {
    log("stdin closed; shutting down");
  });
}