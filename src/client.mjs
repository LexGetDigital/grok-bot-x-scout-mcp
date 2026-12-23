/**
 * Grok Bot Webhook Routine client (zero dependencies: node:crypto + global fetch).
 *
 * Flow — designed so there is ZERO race condition:
 *   1. Generate an ephemeral ntfy topic + (optionally) an AES-256-GCM key.
 *   2. Open the SSE subscription on the reply topic FIRST and wait for its
 *      response headers, so the stream is guaranteed to exist before the
 *      webhook fires.
 *   3. POST to the user's Grok Bot Webhook Routine with the reply URL and,
 *      when encryption is enabled, the one-shot reply key.
 *   4. Read the SSE stream line-by-line, decrypt/parse the routine's reply,
 *      validate + normalize it, then tear everything down.
 */

import { randomBytes } from "node:crypto";
import { generateKeyB64, decryptEnvelope } from "./crypto.mjs";

const DEFAULT_NTFY_BASE_URL = "https://ntfy.sh";
const DEFAULT_TIMEOUT_MS = 120_000;

function stripTrailingSlash(url) {
  return String(url).replace(/\/+$/, "");
}

/**
 * Yield lines from a Web ReadableStream (the SSE response body), splitting on
 * \n or \r\n. ntfy publishes each event as a single-line `data:` JSON payload.
 */
async function* readLines(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) yield buffer;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* stream already errored/cancelled — nothing to release */
    }
  }
}

/**
 * Validate + normalize the routine's reply object.
 * Requires at least `answer` (string); normalizes citations/query/completed_at.
 */
function normalizeScoutResult(obj) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("Scout reply is not a JSON object");
  }
  if (typeof obj.answer !== "string") {
    throw new Error("Scout reply is missing a string `answer` field");
  }
  const citations = Array.isArray(obj.citations)
    ? obj.citations
        .filter((c) => c !== null && typeof c === "object" && !Array.isArray(c))
        .map((c) => ({
          title: typeof c.title === "string" ? c.title : "",
          url: typeof c.url === "string" ? c.url : "",
        }))
    : [];
  return {
    answer: obj.answer,
    citations,
    query: typeof obj.query === "string" ? obj.query : "",
    completed_at: typeof obj.completed_at === "string" ? obj.completed_at : "",
  };
}

/**
 * Run one scout round-trip against the user's Grok Bot Webhook Routine.
 *
 * @param {object}   opts
 * @param {string}   opts.webhookUrl   Grok Bot Webhook Routine URL (required)
 * @param {string}   opts.webhookKey   Bearer token for the webhook (required, never logged)
 * @param {string}   [opts.topic]      Search query / research question ("" = routine default roundup)
 * @param {string}   [opts.ntfyBaseUrl] ntfy-compatible relay base URL
 *                                    (default: process.env.X_SCOUT_NTFY_URL || "https://ntfy.sh")
 * @param {number}   [opts.timeoutMs=120000]
 * @param {boolean}  [opts.encrypt=true]  Use AES-256-GCM E2E encryption for the reply
 * @returns {Promise<{answer: string, citations: Array<{title: string, url: string}>, query: string, completed_at: string}>}
 */
export async function runScout({
  webhookUrl,
  webhookKey,
  topic,
  ntfyBaseUrl,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  encrypt = true,
} = {}) {
  if (typeof webhookUrl !== "string" || webhookUrl.length === 0) {
    throw new Error("webhookUrl is required");
  }
  if (typeof webhookKey !== "string" || webhookKey.length === 0) {
    throw new Error("webhookKey is required");
  }

  const base = stripTrailingSlash(
    ntfyBaseUrl || process.env.X_SCOUT_NTFY_URL || DEFAULT_NTFY_BASE_URL,
  );
  const ntfyTopic = `xscout-${randomBytes(16).toString("hex")}`;
  const replyUrl = `${base}/${ntfyTopic}`;
  const keyB64 = encrypt === true ? generateKeyB64() : null;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    // (1) Subscribe to the ephemeral reply topic BEFORE triggering the webhook.
    const sseResponse = await fetch(`${replyUrl}/sse`, {
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
    });
    if (!sseResponse.ok) {
      throw new Error(`Could not open ntfy SSE stream (HTTP ${sseResponse.status})`);
    }
    if (!sseResponse.body) {
      throw new Error("ntfy SSE response has no body");
    }

    // (2) Trigger the Grok Bot Webhook Routine.
    const webhookBody = { reply_url: replyUrl };
    if (typeof topic === "string" && topic.length > 0) webhookBody.topic = topic;
    if (encrypt === true) webhookBody.reply_key_b64 = keyB64;

    const webhookResponse = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webhookKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(webhookBody),
      signal: controller.signal,
    });
    if (!webhookResponse.ok) {
      // Clean error with the HTTP status only — NEVER include the webhook key.
      throw new Error(`Grok Bot Webhook responded with HTTP ${webhookResponse.status}`);
    }
    // Drain the webhook response body so the connection can be released.
    await webhookResponse.arrayBuffer().catch(() => {});

    // (3) Wait for the routine's reply on the SSE stream.
    for await (const line of readLines(sseResponse.body)) {
      if (!line.startsWith("data:")) continue; // SSE comments / event: / blank lines
      const data = line.slice(5).trim();
      if (data.length === 0) continue;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        continue; // non-JSON data line — skip
      }
      if (event === null || typeof event !== "object" || event.event !== "message") continue;
      let rawPayload = typeof event.message === "string" ? event.message : "";
      if (event.attachment && typeof event.attachment.url === "string" && event.attachment.url.length > 0) {
        const attUrl = new URL(event.attachment.url);
        const baseOrigin = new URL(base).origin;
        if (attUrl.origin !== baseOrigin) {
          throw new Error(`Refusing to fetch ntfy attachment from unexpected origin: ${attUrl.origin}`);
        }
        const attResponse = await fetch(attUrl, { signal: controller.signal });
        if (!attResponse.ok) {
          throw new Error(`Could not fetch ntfy attachment (HTTP ${attResponse.status})`);
        }
        rawPayload = await attResponse.text();
      }
      if (rawPayload.length === 0) continue;
      let reply;
      try {
        reply = JSON.parse(rawPayload);
      } catch {
        continue; // routine sent a non-JSON message — keep waiting
      }
      let answerObj;
      if (reply !== null && typeof reply === "object" && reply.encrypted === true) {
        answerObj = decryptEnvelope(reply, keyB64);
      } else {
        answerObj = reply;
      }
      return normalizeScoutResult(answerObj);
    }

    throw new Error(
      timedOut
        ? `Scout timed out after ${timeoutMs}ms waiting for the Grok Bot reply`
        : "ntfy stream closed without a scout reply",
    );
  } catch (err) {
    if (timedOut) {
      throw new Error(`Scout timed out after ${timeoutMs}ms waiting for the Grok Bot reply`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    controller.abort(); // tear down the SSE stream (and anything still in flight)
  }
}