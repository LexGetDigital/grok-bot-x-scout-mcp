import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { runScout } from "../src/client.mjs";
import { encryptEnvelope } from "../src/crypto.mjs";
import {
  createMockGrokNtfy,
  listenMock,
  closeMock,
  waitFor,
  MOCK_WEBHOOK_KEY,
} from "./mock-grok-ntfy.mjs";

const EXPECTED_CITATIONS = [
  { title: "Example post", url: "https://x.com/example/status/1234567890" },
  { title: "Example article", url: "https://example.com/article" },
];
const EXPECTED_COMPLETED_AT = "2026-12-23T00:00:00.000Z";

test("encrypted round-trip: x_search with a topic (SSE opened before webhook)", async (t) => {
  const mock = createMockGrokNtfy();
  const baseUrl = await listenMock(mock.server);
  t.after(() => closeMock(mock.server));

  const topic = "what are people saying about node 24?";
  const result = await runScout({
    webhookUrl: `${baseUrl}/webhook`,
    webhookKey: MOCK_WEBHOOK_KEY,
    topic,
    ntfyBaseUrl: baseUrl,
    timeoutMs: 10_000,
    encrypt: true,
  });

  // Decrypted, normalized result
  assert.equal(result.answer, `Synthesized answer for: ${topic}`);
  assert.deepEqual(result.citations, EXPECTED_CITATIONS);
  assert.equal(result.query, topic);
  assert.equal(result.completed_at, EXPECTED_COMPLETED_AT);

  // Zero race condition: the SSE subscription arrived BEFORE the webhook POST
  assert.deepEqual(mock.events, ["sse-open", "webhook"]);

  // Webhook contract: Bearer auth, reply_url, topic, 32-byte reply key
  assert.equal(mock.webhookAuthHeaders[0], `Bearer ${MOCK_WEBHOOK_KEY}`);
  const body = mock.webhookBodies[0];
  assert.equal(body.topic, topic);
  assert.match(body.reply_url, /^http:\/\/127\.0\.0\.1:\d+\/xscout-[0-9a-f]{32}$/);
  assert.equal(typeof body.reply_key_b64, "string");
  assert.equal(Buffer.from(body.reply_key_b64, "base64").length, 32);

  // On-the-wire proof of E2E encryption: the ntfy frame carries only the
  // envelope — the plaintext answer never crosses the relay.
  const frame = mock.publishedFrames[0];
  const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
  const ntfyEvent = JSON.parse(dataLine.slice("data: ".length));
  assert.equal(ntfyEvent.event, "message");
  const wirePayload = JSON.parse(ntfyEvent.message);
  assert.equal(wirePayload.encrypted, true);
  assert.equal(wirePayload.alg, "A256GCM");
  assert.equal(Buffer.from(wirePayload.iv_b64, "base64").length, 12);
  assert.equal(Buffer.from(wirePayload.tag_b64, "base64").length, 16);
  assert.ok(!frame.includes("Synthesized answer"), "plaintext must not traverse the relay");
});

test("plaintext round-trip when encrypt=false", async (t) => {
  const mock = createMockGrokNtfy();
  const baseUrl = await listenMock(mock.server);
  t.after(() => closeMock(mock.server));

  const result = await runScout({
    webhookUrl: `${baseUrl}/webhook`,
    webhookKey: MOCK_WEBHOOK_KEY,
    topic: "plaintext query",
    ntfyBaseUrl: baseUrl,
    timeoutMs: 10_000,
    encrypt: false,
  });

  assert.equal(result.answer, "Synthesized answer for: plaintext query");
  assert.deepEqual(result.citations, EXPECTED_CITATIONS);
  assert.equal(result.query, "plaintext query");

  // No reply key was sent, and the relay frame carries plaintext JSON.
  const body = mock.webhookBodies[0];
  assert.equal(body.reply_key_b64, undefined);
  const frame = mock.publishedFrames[0];
  const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
  const ntfyEvent = JSON.parse(dataLine.slice("data: ".length));
  const wirePayload = JSON.parse(ntfyEvent.message);
  assert.equal(wirePayload.encrypted, undefined);
  assert.equal(wirePayload.answer, "Synthesized answer for: plaintext query");
});

test("default roundup: empty/omitted topic is left out of the webhook body", async (t) => {
  const mock = createMockGrokNtfy();
  const baseUrl = await listenMock(mock.server);
  t.after(() => closeMock(mock.server));

  // Explicit empty string
  const r1 = await runScout({
    webhookUrl: `${baseUrl}/webhook`,
    webhookKey: MOCK_WEBHOOK_KEY,
    topic: "",
    ntfyBaseUrl: baseUrl,
    timeoutMs: 10_000,
  });
  // Topic key omitted entirely (encrypt defaults to true)
  const r2 = await runScout({
    webhookUrl: `${baseUrl}/webhook`,
    webhookKey: MOCK_WEBHOOK_KEY,
    ntfyBaseUrl: baseUrl,
    timeoutMs: 10_000,
  });

  assert.equal("topic" in mock.webhookBodies[0], false);
  assert.equal("topic" in mock.webhookBodies[1], false);
  assert.equal(typeof mock.webhookBodies[0].reply_key_b64, "string"); // encrypt defaults to true
  assert.equal(typeof mock.webhookBodies[1].reply_key_b64, "string");
  for (const result of [r1, r2]) {
    assert.equal(result.answer, "Synthesized answer for: (default roundup)");
    assert.equal(result.query, "");
    assert.equal(result.completed_at, EXPECTED_COMPLETED_AT);
  }
  // Each call uses a fresh ephemeral topic
  assert.notEqual(mock.webhookBodies[0].reply_url, mock.webhookBodies[1].reply_url);
});

test("non-2xx webhook response throws a clean error and does NOT leak the webhook key", async (t) => {
  const mock = createMockGrokNtfy({ webhookStatus: 500, deliverReply: false });
  const baseUrl = await listenMock(mock.server);
  t.after(() => closeMock(mock.server));

  await assert.rejects(
    runScout({
      webhookUrl: `${baseUrl}/webhook`,
      webhookKey: MOCK_WEBHOOK_KEY,
      topic: "must not leak",
      ntfyBaseUrl: baseUrl,
      timeoutMs: 10_000,
    }),
    (err) => {
      assert.match(err.message, /HTTP 500/);
      assert.ok(!err.message.includes(MOCK_WEBHOOK_KEY), "message must not contain the key");
      assert.ok(!String(err.stack).includes(MOCK_WEBHOOK_KEY), "stack must not contain the key");
      return true;
    },
  );

  // The SSE subscription must have been torn down after the failure.
  assert.ok(await waitFor(() => mock.sseClientCount() === 0), "SSE stream should be aborted");
});

test("timeout aborts cleanly", async (t) => {
  const mock = createMockGrokNtfy({ deliverReply: false }); // webhook OK, but no reply ever published
  const baseUrl = await listenMock(mock.server);
  t.after(() => closeMock(mock.server));

  const started = Date.now();
  await assert.rejects(
    runScout({
      webhookUrl: `${baseUrl}/webhook`,
      webhookKey: MOCK_WEBHOOK_KEY,
      topic: "never answered",
      ntfyBaseUrl: baseUrl,
      timeoutMs: 300,
    }),
    (err) => {
      assert.match(err.message, /timed out after 300ms/i);
      assert.ok(!err.message.includes(MOCK_WEBHOOK_KEY), "message must not contain the key");
      return true;
    },
  );
  assert.ok(Date.now() - started < 5_000, "must not hang");
});

test("invalid replies are rejected with clear errors", async (t) => {
  // One-off server that publishes an encrypted reply missing `answer`.
  let sseRes = null;
  const badServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/sse")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      sseRes = res;
      return;
    }
    if (req.method === "POST" && url.pathname === "/webhook") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw);
        res.writeHead(200);
        res.end("{}");
        const payload = encryptEnvelope({ nope: 1 }, body.reply_key_b64);
        const frame = `event: message\ndata: ${JSON.stringify({
          event: "message",
          topic: "x",
          message: JSON.stringify(payload),
        })}\n\n`;
        setTimeout(() => {
          if (sseRes && !sseRes.writableEnded) sseRes.write(frame);
        }, 10);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const badBase = await listenMock(badServer);
  t.after(() => closeMock(badServer));

  await assert.rejects(
    runScout({
      webhookUrl: `${badBase}/webhook`,
      webhookKey: MOCK_WEBHOOK_KEY,
      topic: "bad reply",
      ntfyBaseUrl: badBase,
      timeoutMs: 5_000,
    }),
    /missing a string `answer` field/i,
  );
});

test("ntfy attachment reply (>4KB) is fetched from same origin and decrypted", async (t) => {
  let sseRes = null;
  let storedAttachment = "";
  const attServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/sse")) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": open\n\n");
      sseRes = res;
      return;
    }
    if (req.method === "GET" && url.pathname === "/file/big-report.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(storedAttachment);
      return;
    }
    if (req.method === "POST" && url.pathname === "/webhook") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw);
        const bigAnswer = "M2 Ultra roundup: " + "A".repeat(5000);
        storedAttachment = JSON.stringify(
          encryptEnvelope(
            {
              answer: bigAnswer,
              citations: [{ title: "Release", url: "https://example.com/r1" }],
              query: "default",
              completed_at: "2026-12-23T19:30:00Z",
            },
            body.reply_key_b64,
          ),
        );
        res.writeHead(200);
        res.end("{}");
        const origin = new URL(body.reply_url).origin;
        const frame = `event: message\ndata: ${JSON.stringify({
          event: "message",
          topic: "x",
          message: "You received a file: attachment.json",
          attachment: {
            name: "attachment.json",
            type: "application/json",
            url: `${origin}/file/big-report.json`,
          },
        })}\n\n`;
        setTimeout(() => {
          if (sseRes && !sseRes.writableEnded) sseRes.write(frame);
        }, 10);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const base = await listenMock(attServer);
  t.after(() => closeMock(attServer));

  const res = await runScout({
    webhookUrl: `${base}/webhook`,
    webhookKey: MOCK_WEBHOOK_KEY,
    ntfyBaseUrl: base,
    timeoutMs: 5_000,
  });
  assert.ok(res.answer.startsWith("M2 Ultra roundup: AAAA"));
  assert.equal(res.answer.length, "M2 Ultra roundup: ".length + 5000);
  assert.equal(res.citations.length, 1);
});

test("ntfy attachment URL from a different origin is rejected", async (t) => {
  let sseRes = null;
  const evilServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/sse")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": open\n\n");
      sseRes = res;
      return;
    }
    if (req.method === "POST" && url.pathname === "/webhook") {
      req.resume();
      req.on("end", () => {
        res.writeHead(200);
        res.end("{}");
        const frame = `event: message\ndata: ${JSON.stringify({
          event: "message",
          topic: "x",
          message: "You received a file: attachment.json",
          attachment: { url: "https://evil.example.com/payload.json" },
        })}\n\n`;
        setTimeout(() => {
          if (sseRes && !sseRes.writableEnded) sseRes.write(frame);
        }, 10);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const base = await listenMock(evilServer);
  t.after(() => closeMock(evilServer));

  await assert.rejects(
    runScout({
      webhookUrl: `${base}/webhook`,
      webhookKey: MOCK_WEBHOOK_KEY,
      ntfyBaseUrl: base,
      timeoutMs: 5_000,
    }),
    /unexpected origin/i,
  );
});