/**
 * AES-256-GCM end-to-end encryption helpers (zero dependencies: node:crypto only).
 *
 * Wire format — the exact JSON "envelope" contract that your Grok Bot Webhook
 * Routine must publish back over ntfy when `reply_key_b64` was provided:
 *
 *   {
 *     "encrypted": true,
 *     "alg": "A256GCM",
 *     "iv_b64": "<standard base64 of the 12-byte IV>",
 *     "tag_b64": "<standard base64 of the 16-byte GCM auth tag>",
 *     "ciphertext_b64": "<standard base64 of the AES-256-GCM ciphertext>"
 *   }
 *
 * Parameters: AES-256-GCM, 12-byte random IV, empty additional
 * authenticated data (no AAD), 16-byte auth tag, UTF-8 JSON plaintext.
 */

import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

const ALG = "A256GCM";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Permissive standard-base64 sanity check (also tolerates base64url, no padding required). */
const BASE64_RE = /^[A-Za-z0-9+/_-]*={0,2}$/;

function assertBase64String(value, field) {
  if (typeof value !== "string" || !BASE64_RE.test(value)) {
    throw new Error(`Invalid envelope: ${field} must be a base64 string`);
  }
}

function decodeKey(keyB64) {
  assertBase64String(keyB64, "keyB64");
  const key = Buffer.from(keyB64, "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error(`keyB64 must decode to exactly ${KEY_BYTES} bytes`);
  }
  return key;
}

/**
 * Generate a fresh 256-bit key, returned as a standard base64 string.
 * @returns {string}
 */
export function generateKeyB64() {
  return randomBytes(KEY_BYTES).toString("base64");
}

/**
 * Encrypt a JSON-serializable object into an AES-256-GCM envelope.
 * Used by tests and for round-trip verification of the routine contract.
 *
 * @param {object} obj - JSON-serializable object
 * @param {string} keyB64 - 32-byte key as base64
 * @returns {{encrypted: true, alg: "A256GCM", iv_b64: string, tag_b64: string, ciphertext_b64: string}}
 */
export function encryptEnvelope(obj, keyB64) {
  const key = decodeKey(keyB64);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(obj), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    encrypted: true,
    alg: ALG,
    iv_b64: iv.toString("base64"),
    tag_b64: tag.toString("base64"),
    ciphertext_b64: ciphertext.toString("base64"),
  };
}

/**
 * Decrypt an AES-256-GCM envelope back into a JSON object.
 * Throws on any validation failure or authentication failure.
 *
 * @param {object} envelope - the envelope object (see module header)
 * @param {string} keyB64 - 32-byte key as base64
 * @returns {object} the decrypted JSON object
 */
export function decryptEnvelope(envelope, keyB64) {
  if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error("Invalid envelope: expected a JSON object");
  }
  if (envelope.encrypted !== true) {
    throw new Error("Invalid envelope: encrypted must be true");
  }
  if (envelope.alg !== ALG) {
    throw new Error(`Unsupported envelope algorithm: ${String(envelope.alg)}`);
  }
  assertBase64String(envelope.iv_b64, "iv_b64");
  const iv = Buffer.from(envelope.iv_b64, "base64");
  if (iv.length !== IV_BYTES) {
    throw new Error(`Invalid envelope: iv_b64 must decode to exactly ${IV_BYTES} bytes`);
  }
  assertBase64String(envelope.tag_b64, "tag_b64");
  const tag = Buffer.from(envelope.tag_b64, "base64");
  if (tag.length !== TAG_BYTES) {
    throw new Error(`Invalid envelope: tag_b64 must decode to exactly ${TAG_BYTES} bytes`);
  }
  assertBase64String(envelope.ciphertext_b64, "ciphertext_b64");
  const key = decodeKey(keyB64);
  const ciphertext = Buffer.from(envelope.ciphertext_b64, "base64");

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  let parsed;
  try {
    parsed = JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw new Error("Decrypted payload is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Decrypted payload is not a JSON object");
  }
  return parsed;
}