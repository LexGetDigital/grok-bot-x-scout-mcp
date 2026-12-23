import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { generateKeyB64, encryptEnvelope, decryptEnvelope } from "../src/crypto.mjs";

test("generateKeyB64 returns 32 random bytes as standard base64", () => {
  const key = generateKeyB64();
  assert.equal(typeof key, "string");
  // 32 bytes -> 44 base64 chars with a single "=" padding char
  assert.match(key, /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(Buffer.from(key, "base64").length, 32);
  // Keys must be random / unique
  assert.notEqual(key, generateKeyB64());
});

test("AES-256-GCM encrypt/decrypt round-trip", () => {
  const key = generateKeyB64();
  const payload = {
    answer: "# Hello **world**\n\n- [a post](https://x.com/a/status/1)",
    citations: [{ title: "a post", url: "https://x.com/a/status/1" }],
    query: "round trip",
    completed_at: "2026-12-23T00:00:00.000Z",
  };

  const envelope = encryptEnvelope(payload, key);
  assert.equal(envelope.encrypted, true);
  assert.equal(envelope.alg, "A256GCM");
  assert.equal(Buffer.from(envelope.iv_b64, "base64").length, 12);
  assert.equal(Buffer.from(envelope.tag_b64, "base64").length, 16);
  assert.equal(typeof envelope.ciphertext_b64, "string");

  assert.deepEqual(decryptEnvelope(envelope, key), payload);
});

test("decryptEnvelope with the wrong key throws", () => {
  const envelope = encryptEnvelope({ answer: "secret" }, generateKeyB64());
  assert.throws(() => decryptEnvelope(envelope, generateKeyB64()), /unable to authenticate/i);
});

test("decryptEnvelope with a tampered auth tag throws", () => {
  const key = generateKeyB64();
  const envelope = encryptEnvelope({ answer: "secret" }, key);
  const tag = Buffer.from(envelope.tag_b64, "base64");
  tag[0] ^= 0xff;
  const tampered = { ...envelope, tag_b64: tag.toString("base64") };
  assert.throws(() => decryptEnvelope(tampered, key), /unable to authenticate/i);
});

test("decryptEnvelope with a tampered ciphertext throws", () => {
  const key = generateKeyB64();
  const envelope = encryptEnvelope({ answer: "secret" }, key);
  const ct = Buffer.from(envelope.ciphertext_b64, "base64");
  ct[0] ^= 0xff;
  const tampered = { ...envelope, ciphertext_b64: ct.toString("base64") };
  assert.throws(() => decryptEnvelope(tampered, key));
});

test("decryptEnvelope rejects an unsupported alg", () => {
  const key = generateKeyB64();
  const envelope = encryptEnvelope({ answer: "x" }, key);
  assert.throws(() => decryptEnvelope({ ...envelope, alg: "AES-128-GCM" }, key), /algorithm/i);
  assert.throws(() => decryptEnvelope({ ...envelope, alg: undefined }, key), /algorithm/i);
});

test("decryptEnvelope rejects envelopes not marked encrypted", () => {
  const key = generateKeyB64();
  const envelope = encryptEnvelope({ answer: "x" }, key);
  assert.throws(() => decryptEnvelope({ ...envelope, encrypted: false }, key), /encrypted/i);
  assert.throws(() => decryptEnvelope({ ...envelope, encrypted: "true" }, key), /encrypted/i);
  assert.throws(() => decryptEnvelope(null, key), /envelope/i);
  assert.throws(() => decryptEnvelope([1, 2], key), /envelope/i);
});

test("decryptEnvelope rejects bad key / iv / tag lengths and non-base64 fields", () => {
  const key = generateKeyB64();
  const envelope = encryptEnvelope({ answer: "x" }, key);
  assert.throws(() => decryptEnvelope(envelope, "short"), /32 bytes/);
  assert.throws(
    () => decryptEnvelope({ ...envelope, iv_b64: Buffer.alloc(8).toString("base64") }, key),
    /12 bytes/,
  );
  assert.throws(
    () => decryptEnvelope({ ...envelope, tag_b64: Buffer.alloc(4).toString("base64") }, key),
    /16 bytes/,
  );
  assert.throws(
    () => decryptEnvelope({ ...envelope, ciphertext_b64: 42 }, key),
    /ciphertext_b64 must be a base64 string/,
  );
});

test("decryptEnvelope rejects decrypted content that is not a JSON object", () => {
  const keyB64 = generateKeyB64();
  const key = Buffer.from(keyB64, "base64");
  // Manually craft an envelope whose plaintext is a JSON array (not an object)
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update("[1,2,3]", "utf8"), cipher.final()]);
  const envelope = {
    encrypted: true,
    alg: "A256GCM",
    iv_b64: iv.toString("base64"),
    tag_b64: cipher.getAuthTag().toString("base64"),
    ciphertext_b64: ciphertext.toString("base64"),
  };
  assert.throws(() => decryptEnvelope(envelope, keyB64), /not a JSON object/i);
});