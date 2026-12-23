# grok-bot-x-scout-mcp

Let your coding agents search **public X (Twitter) and the web** through **your own Grok Bot Webhook Routine** — with **end-to-end AES-256-GCM encrypted** responses delivered over an **ephemeral `ntfy.sh` topic** (or any self-hosted `ntfy`-compatible relay).

Zero third-party npm dependencies. Zero X API keys. Zero inbound ports.

Works with any MCP client: **Claude Code, Codex, OpenCode, OpenClaw/mcporter**, and plain CLI usage.

## Why

- **Your routine, your quota.** No X/Twitter API keys, no paid API tiers — the search happens inside a Grok Bot Webhook Routine *you* own.
- **Nothing inbound.** The tool only makes outbound HTTPS calls (`POST` to your webhook, `GET` SSE from the relay). It never opens a port, so it works behind NAT, in CI, and on laptops.
- **E2E encrypted replies.** By default the reply key is generated per search and travels only inside the webhook call. The relay (ntfy.sh or yours) only ever sees AES-256-GCM ciphertext — it cannot read your research.
- **Ephemeral topics.** Every search uses a fresh random topic `xscout-<32 hex chars>`; the SSE subscription is opened *before* the webhook fires, so there is no race and no replay surface.
- **Auditably dependency-free.** `dependencies` and `devDependencies` are empty, enforced by CI. The whole runtime is Node.js built-ins: `node:crypto`, `node:http`, `node:readline`, `node:child_process`, `node:path`, `node:url`, `node:test`, global `fetch` / `AbortController` / `TextDecoder`.

## Architecture

```
 +---------------------------------------------------------------+
 |  Coding agent: Claude Code / Codex / OpenCode / mcporter      |
 +-------------------------------+-------------------------------+
                                 |  JSON-RPC 2.0 over stdio
                                 |  (zero inbound ports, ever)
 +-------------------------------v-------------------------------+
 |  grok-bot-x-scout-mcp   (CLI + MCP server, zero npm deps)     |
 |                                                                |
 |  1. generate ephemeral topic xscout-<32 hex> + AES-256 key    |
 |  2. GET  <ntfy>/<topic>/sse      <-- subscribed FIRST          |
 |  3. POST <your Grok Bot Webhook>  { reply_url, topic?,        |
 |                                     reply_key_b64? }           |
 +--------+--------------------------------------------+---------+
          | 3. trigger                                 | 4. reply
          v                                           |  (SSE message event)
 +----------------------+   publish     +-------------+------------+
 | Grok Bot Webhook     |   to reply_   | ntfy relay              |
 | Routine (yours):     |   url         | ntfy.sh (default) or    |
 | searches public X +  | ------------> | self-hosted ntfy-compat |
 | web, AES-256-GCM     |               +-------------------------+
 | encrypts, posts back |
 +----------------------+
          5. client decrypts + validates -->
             { answer, citations[], query, completed_at }
```

1. The MCP server generates a fresh ntfy topic and a 256-bit reply key.
2. It opens `GET <ntfyBaseUrl>/<topic>/sse` (Server-Sent Events) **first** and waits for the response headers.
3. It `POST`s `{ reply_url, topic?, reply_key_b64? }` to your Grok Bot Webhook Routine (`Authorization: Bearer <your-webhook-key>`).
4. Your routine researches the topic, builds `{ answer, citations, query, completed_at }`, optionally AES-256-GCM encrypts it into an envelope, and publishes it to `reply_url` on ntfy.
5. The SSE stream delivers the envelope; the client decrypts, validates, normalizes, and returns it. Everything is torn down (`AbortController` + timer cleared) in a `finally`.

### Wire contract

Webhook request body (sent by this tool):

```json
{
  "reply_url": "https://ntfy.sh/xscout-<32-hex-chars>",
  "topic": "optional search query — omitted for the default roundup",
  "reply_key_b64": "optional base64(32-byte AES-256 key) — omitted when --no-encrypt"
}
```

Reply payload the routine must publish as the ntfy message text (plaintext mode):

```json
{
  "answer": "Markdown answer (required, string)",
  "citations": [{ "title": "…", "url": "https://…" }],
  "query": "the topic string",
  "completed_at": "2026-12-23T00:00:00.000Z"
}
```

Encrypted envelope (default mode) — exactly what `decryptEnvelope()` accepts:

```json
{
  "encrypted": true,
  "alg": "A256GCM",
  "iv_b64": "<base64 of 12-byte IV>",
  "tag_b64": "<base64 of 16-byte GCM auth tag>",
  "ciphertext_b64": "<base64 of AES-256-GCM ciphertext of the JSON above>"
}
```

AES-256-GCM parameters: 12-byte random IV, **empty AAD**, 16-byte auth tag, standard base64 with padding.

## Setup

### 1. Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `GROK_BOT_WEBHOOK_URL` | yes | — | Your Grok Bot Webhook Routine URL, e.g. `https://api2.cursor.sh/automations/webhook/<your-id>` |
| `GROK_BOT_WEBHOOK_KEY` | yes | — | Bearer key for the webhook. Never logged, never echoed in errors. |
| `X_SCOUT_NTFY_URL` | no | `https://ntfy.sh` | Base URL of any `ntfy`-compatible relay (great for self-hosting: `https://ntfy.example.com`) |

### 2. Grok Bot Routine setup prompt

Create your Grok Bot Webhook Routine (e.g. a Cursor automation webhook, or any webhook-triggered agent that can make HTTP calls) and paste this prompt into its instructions. It matches the exact contract implemented by this tool:

```text
You are my "X Scout" research routine. You are triggered by an HTTP POST webhook
whose JSON body contains:

- reply_url (string, required): the ntfy topic URL where you MUST publish your
  final answer, e.g. https://ntfy.sh/xscout-... Publish by sending exactly ONE
  HTTP POST to reply_url with header "Content-Type: text/plain; charset=utf-8"
  and the JSON body described below as the raw message text. Append nothing.
- topic (string, optional): the search query / research question. If absent or
  empty, run your default configured roundup instead.
- reply_key_b64 (string, optional): a one-shot 256-bit AES key, base64-encoded.
  If present you MUST end-to-end encrypt the payload before publishing.

On every invocation:

1. Research `topic` across public X (Twitter) posts and the open web. If
   `topic` is absent, run the default roundup.
2. Build this JSON result object (exact field names):
   {
     "answer": "Markdown-synthesized answer to the question",
     "citations": [ { "title": "short title", "url": "https://x.com/... or https://..." } ],
     "query": "the topic string you researched (empty string for the default roundup)",
     "completed_at": "ISO-8601 UTC timestamp, e.g. 2026-12-23T12:00:00.000Z"
   }
   `answer` is required and must be a string. Every citation must be a real,
   visitable URL.
3. Encrypt ONLY if reply_key_b64 was provided:
   - key       = base64-decode(reply_key_b64)   (32 bytes)
   - iv        = 12 fresh random bytes
   - mode      = AES-256-GCM, additional authenticated data = EMPTY (none)
   - plaintext = UTF-8 bytes of the compact JSON from step 2
   - tag       = the 16-byte GCM authentication tag
   Build the envelope (all values standard base64 WITH padding):
   { "encrypted": true, "alg": "A256GCM",
     "iv_b64": base64(iv), "tag_b64": base64(tag),
     "ciphertext_b64": base64(ciphertext) }
   Reference implementation (Node.js):
     const crypto = require("crypto");
     const key = Buffer.from(reply_key_b64, "base64");
     const iv = crypto.randomBytes(12);
     const c = crypto.createCipheriv("aes-256-gcm", key, iv);
     const ct = Buffer.concat([c.update(JSON.stringify(result), "utf8"), c.final()]);
     const envelope = {
       encrypted: true, alg: "A256GCM",
       iv_b64: iv.toString("base64"),
       tag_b64: c.getAuthTag().toString("base64"),
       ciphertext_b64: ct.toString("base64"),
     };
4. Publish: send exactly ONE HTTP POST to reply_url with
   "Content-Type: text/plain; charset=utf-8" and body = compact JSON of the
   envelope (step 3), or of the plain result (step 2) when no key was provided.
5. Never include reply_key_b64, any key material, or internal reasoning in the
   published message. Never publish more than one message per invocation.

The subscriber is already listening on <reply_url>/sse before it calls you. It
will read the ntfy "message" event, JSON-parse the message text, and — when
"encrypted" === true — AES-256-GCM decrypt it with the same key, then validate
answer (string), citations (array of {title,url}), query (string) and
completed_at (string).
```

### 3. Install

```bash
git clone <this-repo> && cd grok-bot-x-scout-mcp
# no npm install needed — zero dependencies
export GROK_BOT_WEBHOOK_URL="https://api2.cursor.sh/automations/webhook/<your-id>"
export GROK_BOT_WEBHOOK_KEY="<your-webhook-key>"
```

Requires Node.js >= 23.6.0 (Node 24 recommended).

## CLI usage

```bash
# Search public X + the web (Markdown out, E2E encrypted by default)
grok-bot-x-scout-mcp search "what are people saying about Node 24 releases?"

# Raw JSON out, custom timeout
grok-bot-x-scout-mcp search "rust vs go for CLIs in 2026" --json --timeout 60

# Default roundup configured in your routine (empty topic payload)
grok-bot-x-scout-mcp roundup

# Skip E2E encryption (relay could read replies — not recommended)
grok-bot-x-scout-mcp search "public info only" --no-encrypt

# Use a self-hosted ntfy-compatible relay
X_SCOUT_NTFY_URL="https://ntfy.example.com" grok-bot-x-scout-mcp roundup

# Start the MCP stdio server (what MCP clients launch)
grok-bot-x-scout-mcp            # or: grok-bot-x-scout-mcp mcp
```

Flags: `--json`, `--timeout <sec>` (default 120), `--no-encrypt`, `-h/--help`.
Exit codes: `0` success, `1` runtime error, `2` usage error.

## MCP client configuration

The server speaks stdio JSON-RPC 2.0 and exposes two tools: `x_search`
(`topic` required, optional `timeout_sec`, `encrypt`) and `x_roundup`
(optional `timeout_sec`, `encrypt`). Point any MCP client at:

```
command: node
args:    /absolute/path/to/grok-bot-x-scout-mcp/bin/grok-bot-x-scout-mcp.mjs
```

### Claude Code

Project `.mcp.json` (or `claude mcp add`):

```json
{
  "mcpServers": {
    "grok-bot-x-scout": {
      "command": "node",
      "args": ["/absolute/path/to/grok-bot-x-scout-mcp/bin/grok-bot-x-scout-mcp.mjs"],
      "env": {
        "GROK_BOT_WEBHOOK_URL": "https://api2.cursor.sh/automations/webhook/<your-id>",
        "GROK_BOT_WEBHOOK_KEY": "<your-webhook-key>"
      }
    }
  }
}
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.grok-bot-x-scout]
command = "node"
args = ["/absolute/path/to/grok-bot-x-scout-mcp/bin/grok-bot-x-scout-mcp.mjs"]

[mcp_servers.grok-bot-x-scout.env]
GROK_BOT_WEBHOOK_URL = "https://api2.cursor.sh/automations/webhook/<your-id>"
GROK_BOT_WEBHOOK_KEY = "<your-webhook-key>"
```

### OpenCode

`opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "grok-bot-x-scout": {
      "type": "local",
      "command": [
        "node",
        "/absolute/path/to/grok-bot-x-scout-mcp/bin/grok-bot-x-scout-mcp.mjs"
      ],
      "enabled": true,
      "environment": {
        "GROK_BOT_WEBHOOK_URL": "https://api2.cursor.sh/automations/webhook/<your-id>",
        "GROK_BOT_WEBHOOK_KEY": "<your-webhook-key>"
      }
    }
  }
}
```

### mcporter (OpenClaw and friends)

`mcporter.json`:

```json
{
  "mcpServers": {
    "grok-bot-x-scout": {
      "command": "node",
      "args": ["/absolute/path/to/grok-bot-x-scout-mcp/bin/grok-bot-x-scout-mcp.mjs"],
      "env": {
        "GROK_BOT_WEBHOOK_URL": "https://api2.cursor.sh/automations/webhook/<your-id>",
        "GROK_BOT_WEBHOOK_KEY": "<your-webhook-key>"
      }
    }
  }
}
```

Verify with `mcporter list grok-bot-x-scout`, then call `x_search` / `x_roundup`
through your agent as usual.

## Security notes

- **The webhook key is sacred.** It is only ever placed in the `Authorization: Bearer` header. Error messages carry HTTP status codes only — never the key. Tests assert this.
- **E2E by default.** The AES-256-GCM reply key is generated per search (`crypto.randomBytes(32)`), sent only to your own routine over TLS, and used to decrypt the reply locally. ntfy.sh (or any relay) sees ciphertext only.
- **Ephemeral, subscribe-first topics.** `xscout-<random 128-bit>` topics; the SSE subscription is established before the webhook POST, eliminating the reply-race window.
- **Fail-closed crypto.** Any envelope validation or GCM authentication failure throws; the client never returns unverified content as if it were verified.
- **Self-host the relay.** Set `X_SCOUT_NTFY_URL` to your own [ntfy](https://docs.ntfy.sh) server (or any ntfy-compatible relay) if you prefer not to use ntfy.sh at all. With E2E encryption on, even a curious relay learns nothing but metadata.
- **CI enforcement.** `dependencies`/`devDependencies` must stay empty (CI fails otherwise) and every commit is secret-scanned with gitleaks.

## Development

```bash
npm test        # node --test test/*.test.mjs — zero-dependency test suite
```

The suite covers AES-256-GCM round-trips and failure modes, a full local
mock of the webhook + ntfy relay (encrypted, plaintext, roundup, error, and
timeout paths), and an end-to-end MCP stdio session against the real binary.

## License

[MIT](LICENSE) © 2026 LexGetDigital