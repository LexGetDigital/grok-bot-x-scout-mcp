#!/usr/bin/env node
/**
 * grok-bot-x-scout-mcp — CLI + MCP stdio server entrypoint.
 * Zero dependencies. Requires Node.js >= 23.6.0 (ESM, global fetch).
 */

import { startMcpServer, formatScoutMarkdown } from "../src/mcp.mjs";
import { runScout } from "../src/client.mjs";

const USAGE = `grok-bot-x-scout-mcp v0.1.0 — search public X & the web through your own Grok Bot Webhook Routine

Zero dependencies. Zero inbound ports. End-to-end AES-256-GCM over ephemeral ntfy topics.

Usage:
  grok-bot-x-scout-mcp                     Start the MCP stdio server (default)
  grok-bot-x-scout-mcp mcp                 Start the MCP stdio server
  grok-bot-x-scout-mcp search <topic...>   Search public X and the web
  grok-bot-x-scout-mcp roundup             Run your routine's default roundup

Options:
  --json            Print the raw JSON result instead of Markdown
  --timeout <sec>   Abort after <sec> seconds (default: 120)
  --no-encrypt      Disable AES-256-GCM end-to-end encryption
  -h, --help        Show this help

Environment:
  GROK_BOT_WEBHOOK_URL    Your Grok Bot Webhook Routine URL (required)
  GROK_BOT_WEBHOOK_KEY    Your Grok Bot Webhook key (required; never logged)
  X_SCOUT_NTFY_URL        ntfy-compatible relay base URL (default: https://ntfy.sh)

Examples:
  export GROK_BOT_WEBHOOK_URL="https://api2.cursor.sh/automations/webhook/<your-id>"
  export GROK_BOT_WEBHOOK_KEY="<your-webhook-key>"
  grok-bot-x-scout-mcp search "what are people saying about Node 24?"
  grok-bot-x-scout-mcp roundup --json --timeout 60
`;

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

function parseFlags(argv) {
  const flags = { json: false, noEncrypt: false, timeoutSec: null, help: false, positionals: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--no-encrypt") {
      flags.noEncrypt = true;
    } else if (arg === "--timeout") {
      const raw = argv[++i];
      const sec = Number(raw);
      if (raw === undefined || !Number.isFinite(sec) || sec <= 0) {
        fail(`--timeout requires a positive number of seconds (got ${JSON.stringify(raw ?? "")})`);
      }
      flags.timeoutSec = sec;
    } else if (arg === "--") {
      flags.positionals.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith("-") && arg.length > 1) {
      fail(`Unknown option: ${arg}`);
    } else {
      flags.positionals.push(arg);
    }
  }
  return flags;
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (command === undefined || command === "mcp") {
    startMcpServer();
    return;
  }

  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(USAGE);
    return;
  }

  if (command === "search" || command === "roundup") {
    const flags = parseFlags(argv.slice(1));
    if (flags.help) {
      process.stdout.write(USAGE);
      return;
    }

    const topic = command === "search" ? flags.positionals.join(" ").trim() : "";
    if (command === "search" && topic.length === 0) {
      fail("search requires a topic. Usage: grok-bot-x-scout-mcp search <topic...>");
    }

    const webhookUrl = process.env.GROK_BOT_WEBHOOK_URL;
    const webhookKey = process.env.GROK_BOT_WEBHOOK_KEY;
    if (!webhookUrl || !webhookKey) {
      fail("Missing GROK_BOT_WEBHOOK_URL or GROK_BOT_WEBHOOK_KEY environment variable.");
    }

    let result;
    try {
      result = await runScout({
        webhookUrl,
        webhookKey,
        topic,
        timeoutMs: (flags.timeoutSec ?? 120) * 1000,
        encrypt: !flags.noEncrypt,
      });
    } catch (err) {
      fail(err && err.message ? err.message : String(err));
      return;
    }

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatScoutMarkdown(result)}\n`);
    }
    return;
  }

  process.stderr.write(`Unknown command: ${command}\n\n`);
  process.stderr.write(USAGE);
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
  process.exit(1);
});