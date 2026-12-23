/**
 * Shared test double: a local node:http server that simulates BOTH sides of
 * the Grok Bot Webhook Routine transport:
 *
 *   POST /webhook      — validates the Bearer token, records the request body,
 *                        then asynchronously "publishes" the routine's reply
 *                        onto the matching ntfy topic (like the real routine
 *                        would, via an HTTP POST to reply_url).
 *   GET  /<topic>/sse  — long-lived text/event-stream the client subscribes to.
 *
 * The published ntfy message frame mirrors the real relay wire format:
 *   event: message
 *   data: {"id":...,"time":...,"event":"message","topic":...,"message":"<payload JSON string>"}
 *
 * When the webhook body contains `reply_key_b64`, the mock encrypts the reply
 * with AES-256-GCM (proving the E2E path); otherwise it publishes plaintext.
 */

import http from "node:http";
import { encryptEnvelope } from "../src/crypto.mjs";

export const MOCK_WEBHOOK_KEY = "mock-webhook-key-do-not-log";

export function createMockGrokNtfy({ webhookStatus = 200, deliverReply = true } = {}) {
  const sseClients = new Map(); // topic -> ServerResponse
  const webhookBodies = [];
  const webhookAuthHeaders = [];
  const publishedFrames = [];
  const events = []; // arrival order: "sse-open" / "webhook"

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    if (req.method === "GET" && /^\/[^/]+\/sse$/.test(url.pathname)) {
      const topic = url.pathname.slice(1, -"/sse".length);
      events.push("sse-open");
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.flushHeaders();
      res.write(": keep-alive\n\n"); // SSE comment — clients must skip it
      sseClients.set(topic, res);
      req.on("close", () => {
        if (sseClients.get(topic) === res) sseClients.delete(topic);
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/webhook") {
      events.push("webhook");
      let raw = "";
      try {
        for await (const chunk of req) raw += chunk;
      } catch {
        /* client went away mid-upload */
      }
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      webhookBodies.push(body);
      webhookAuthHeaders.push(req.headers.authorization ?? "");

      res.writeHead(webhookStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: webhookStatus >= 200 && webhookStatus < 300 }));

      if (deliverReply && webhookStatus >= 200 && webhookStatus < 300 && body) {
        // Simulate the Grok Bot Routine finishing asynchronously.
        setTimeout(() => {
          publishReply(body).catch(() => {});
        }, 10);
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end("{}");
  });

  async function publishReply(body) {
    let topic;
    try {
      topic = new URL(body.reply_url).pathname.slice(1);
    } catch {
      return;
    }
    const query = typeof body.topic === "string" ? body.topic : "";
    const inner = {
      answer: `Synthesized answer for: ${query || "(default roundup)"}`,
      citations: [
        { title: "Example post", url: "https://x.com/example/status/1234567890" },
        { title: "Example article", url: "https://example.com/article" },
      ],
      query,
      completed_at: "2026-12-23T00:00:00.000Z",
    };
    const payload =
      typeof body.reply_key_b64 === "string"
        ? encryptEnvelope(inner, body.reply_key_b64)
        : inner;
    const ntfyEvent = {
      id: "mockmsg1",
      time: Math.floor(Date.now() / 1000),
      event: "message",
      topic,
      message: JSON.stringify(payload),
    };
    const frame = `event: message\ndata: ${JSON.stringify(ntfyEvent)}\n\n`;
    publishedFrames.push(frame);

    // The client opens its SSE subscription before the webhook fires, but poll
    // briefly anyway so the mock is robust against timing.
    for (let attempt = 0; attempt < 200; attempt++) {
      const sseRes = sseClients.get(topic);
      if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
        sseRes.write(frame);
        return;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  return {
    server,
    webhookBodies,
    webhookAuthHeaders,
    publishedFrames,
    events,
    sseClientCount: () => sseClients.size,
  };
}

export async function listenMock(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

export async function closeMock(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

/** Wait until `predicate()` is true or the deadline passes. */
export async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return predicate();
}