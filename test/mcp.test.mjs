import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  createMockGrokNtfy,
  listenMock,
  closeMock,
  MOCK_WEBHOOK_KEY,
} from "./mock-grok-ntfy.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const binPath = path.join(repoRoot, "bin", "grok-bot-x-scout-mcp.mjs");

const EXPECTED_CITATIONS = [
  { title: "Example post", url: "https://x.com/example/status/1234567890" },
  { title: "Example article", url: "https://example.com/article" },
];

/**
 * Spawn the MCP server binary and return a small JSON-RPC client harness.
 * Every stdout line must be valid JSON (stdout is never polluted with logs).
 */
function spawnMcpClient(env) {
  const child = spawn(process.execPath, [binPath], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => {
    stderr += c;
  });

  const stdoutPollution = [];
  const allMessages = [];
  const pending = new Map(); // id -> { resolve, timer }

  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    if (line.trim().length === 0) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      stdoutPollution.push(line);
      return;
    }
    allMessages.push(msg);
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });

  let nextId = 1;
  function request(method, params) {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method}`));
      }, 20_000);
      pending.set(id, { resolve, timer });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return promise;
  }
  function notify(method, params) {
    const msg = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  return {
    child,
    request,
    notify,
    allMessages,
    stdoutPollution,
    getStderr: () => stderr,
    dispose: () => {
      try {
        child.kill();
      } catch {
        /* already dead */
      }
    },
  };
}

function cleanEnv(extra) {
  const env = { ...process.env };
  delete env.GROK_BOT_WEBHOOK_URL;
  delete env.GROK_BOT_WEBHOOK_KEY;
  delete env.X_SCOUT_NTFY_URL;
  return { ...env, ...extra };
}

test("MCP stdio server: initialize → initialized → ping → tools/list → tools/call (x_search)", async (t) => {
  const mock = createMockGrokNtfy();
  const baseUrl = await listenMock(mock.server);
  t.after(() => closeMock(mock.server));

  const mcp = spawnMcpClient(
    cleanEnv({
      GROK_BOT_WEBHOOK_URL: `${baseUrl}/webhook`,
      GROK_BOT_WEBHOOK_KEY: MOCK_WEBHOOK_KEY,
      X_SCOUT_NTFY_URL: baseUrl,
    }),
  );
  t.after(() => mcp.dispose());

  // 1) initialize
  const init = await mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
  });
  assert.equal(init.jsonrpc, "2.0");
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(init.result.serverInfo.name, "grok-bot-x-scout-mcp");
  assert.equal(init.result.serverInfo.version, "0.1.0");

  // 2) notifications/initialized — a notification: the server must NOT respond
  mcp.notify("notifications/initialized");

  // 3) ping
  const ping = await mcp.request("ping");
  assert.deepEqual(ping.result, {});

  // No unsolicited response to the notification may have appeared
  assert.ok(
    mcp.allMessages.every((m) => m.id === 1 || m.id === 2),
    "notifications/initialized must not produce a response",
  );

  // 4) tools/list
  const list = await mcp.request("tools/list");
  const tools = list.result.tools;
  assert.equal(tools.length, 2);
  const search = tools.find((tool) => tool.name === "x_search");
  const roundup = tools.find((tool) => tool.name === "x_roundup");
  assert.ok(search && roundup, "both tools must be advertised");
  assert.match(search.description, /Search public X \(Twitter\) and the web/);
  assert.deepEqual(search.inputSchema.required, ["topic"]);
  assert.equal(search.inputSchema.properties.topic.type, "string");
  assert.equal(search.inputSchema.properties.timeout_sec.type, "number");
  assert.equal(search.inputSchema.properties.encrypt.type, "boolean");
  assert.match(roundup.description, /default configured roundup/);
  assert.equal(roundup.inputSchema.required, undefined);

  // 5) tools/call x_search — end-to-end through the encrypted mock routine
  const topic = "mcp e2e query";
  const call = await mcp.request("tools/call", {
    name: "x_search",
    arguments: { topic, timeout_sec: 10 },
  });
  assert.equal(call.result.isError, undefined);
  assert.ok(Array.isArray(call.result.content));
  assert.equal(call.result.content[0].type, "text");
  assert.ok(call.result.content[0].text.includes(`Synthesized answer for: ${topic}`));
  assert.ok(call.result.content[0].text.includes("### Citations"));
  assert.ok(call.result.content[0].text.includes("https://x.com/example/status/1234567890"));
  assert.deepEqual(call.result.structuredContent, {
    answer: `Synthesized answer for: ${topic}`,
    citations: EXPECTED_CITATIONS,
    query: topic,
    completed_at: "2026-12-23T00:00:00.000Z",
  });

  // The child actually hit the mock webhook with the encrypted contract
  const body = mock.webhookBodies[0];
  assert.equal(mock.webhookAuthHeaders[0], `Bearer ${MOCK_WEBHOOK_KEY}`);
  assert.equal(body.topic, topic);
  assert.equal(Buffer.from(body.reply_key_b64, "base64").length, 32);

  // 6) unknown method → JSON-RPC error -32601
  const unknown = await mcp.request("no/such/method");
  assert.equal(unknown.error.code, -32601);

  // Hygiene: stdout carried ONLY JSON-RPC; stderr never leaked the key
  assert.deepEqual(mcp.stdoutPollution, [], "stdout must contain only JSON-RPC messages");
  assert.equal(mcp.allMessages.length, 5);
  assert.ok(!mcp.getStderr().includes(MOCK_WEBHOOK_KEY), "stderr must not leak the webhook key");
});

test("MCP tools/call x_roundup sends an empty-topic payload", async (t) => {
  const mock = createMockGrokNtfy();
  const baseUrl = await listenMock(mock.server);
  t.after(() => closeMock(mock.server));

  const mcp = spawnMcpClient(
    cleanEnv({
      GROK_BOT_WEBHOOK_URL: `${baseUrl}/webhook`,
      GROK_BOT_WEBHOOK_KEY: MOCK_WEBHOOK_KEY,
      X_SCOUT_NTFY_URL: baseUrl,
    }),
  );
  t.after(() => mcp.dispose());

  await mcp.request("initialize", { protocolVersion: "2024-11-05" });
  const call = await mcp.request("tools/call", { name: "x_roundup", arguments: {} });
  assert.equal(call.result.isError, undefined);
  assert.deepEqual(call.result.structuredContent, {
    answer: "Synthesized answer for: (default roundup)",
    citations: EXPECTED_CITATIONS,
    query: "",
    completed_at: "2026-12-23T00:00:00.000Z",
  });
  assert.equal("topic" in mock.webhookBodies[0], false);
});

test("MCP tools/call reports missing env vars without crashing", async (t) => {
  // No mock server needed: the server must fail fast before any network I/O.
  const mcp = spawnMcpClient(cleanEnv({}));
  t.after(() => mcp.dispose());

  await mcp.request("initialize", { protocolVersion: "2024-11-05" });
  const call = await mcp.request("tools/call", {
    name: "x_search",
    arguments: { topic: "hello" },
  });
  assert.equal(call.result.isError, true);
  assert.match(
    call.result.content[0].text,
    /Missing GROK_BOT_WEBHOOK_URL or GROK_BOT_WEBHOOK_KEY environment variable\./,
  );
  assert.deepEqual(mcp.stdoutPollution, []);
});

test("MCP unknown tool name returns isError result", async (t) => {
  const mock = createMockGrokNtfy();
  const baseUrl = await listenMock(mock.server);
  t.after(() => closeMock(mock.server));

  const mcp = spawnMcpClient(
    cleanEnv({
      GROK_BOT_WEBHOOK_URL: `${baseUrl}/webhook`,
      GROK_BOT_WEBHOOK_KEY: MOCK_WEBHOOK_KEY,
      X_SCOUT_NTFY_URL: baseUrl,
    }),
  );
  t.after(() => mcp.dispose());

  await mcp.request("initialize", { protocolVersion: "2024-11-05" });
  const call = await mcp.request("tools/call", { name: "x_nope", arguments: {} });
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /Unknown tool: x_nope/);
});