import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

// The Vigil source protocol v1, the source's half (products/vigil/SOURCE-PROTOCOL.md
// sections 2 to 4). GrayPortal can't import Vigil's code (they deploy apart), so
// this is its own copy of the wire format. tests/vigil/protocol.test.ts runs it
// against the shared test vectors, so the two can't drift.

export const PROTOCOL_VERSION = 1;
export const SIGNATURE_WINDOW_S = 300;
export const REQUEST_LIMIT_BYTES = 16 * 1024;
export const REQUESTS_PER_MINUTE = 30;
/** Section 6b: a tool call's body, its result, and calls a minute on one key (its own count) */
export const CALL_LIMIT_BYTES = 4 * 1024;
export const CALL_RESULT_MAX = 2_000;
export const CALLS_PER_MINUTE = 60;

export const HEADERS = {
  keyId: "vigil-key-id",
  timestamp: "vigil-timestamp",
  nonce: "vigil-nonce",
  signature: "vigil-signature",
} as const;

const KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** A new key: a random id and 32 random bytes, and the code that carries both to Vigil (section 2). */
export function newVigilKey(): { keyId: string; secret: string; code: string } {
  const keyId = randomUUID();
  const secret = randomBytes(32).toString("base64url");
  return { keyId, secret, code: `vigil1.grayportal.${keyId}.${secret}` };
}

export function decodeSecret(secret: string): Buffer | null {
  if (!SECRET.test(secret)) return null;
  const b = Buffer.from(secret, "base64url");
  return b.length === 32 ? b : null;
}

export function bodyHash(body: string | Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

const hmac = (secret: Buffer, text: string) => `v1=${createHmac("sha256", secret).update(text, "utf8").digest("base64url")}`;

export function signRequest(secret: Buffer, p: { method: string; path: string; timestamp: string; nonce: string; body: string | Uint8Array }): string {
  return hmac(secret, ["vigil-source-v1", p.method.toUpperCase(), p.path, p.timestamp, p.nonce, bodyHash(p.body)].join("\n"));
}

export function signResponse(secret: Buffer, p: { status: number; nonce: string; body: string | Uint8Array }): string {
  return hmac(secret, ["vigil-source-v1-response", String(p.status), p.nonce, bodyHash(p.body)].join("\n"));
}

/** Constant time whatever the lengths: both sides are hashed first. */
function same(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export type SignedHeaders = { keyId: string; timestamp: string; nonce: string; signature: string };

/** All four headers, well formed, or null. */
export function readHeaders(h: { get(name: string): string | null }): SignedHeaders | null {
  const keyId = h.get(HEADERS.keyId);
  const timestamp = h.get(HEADERS.timestamp);
  const nonce = h.get(HEADERS.nonce);
  const signature = h.get(HEADERS.signature);
  if (!keyId || !timestamp || !nonce || !signature) return null;
  if (!KEY_ID.test(keyId) || !/^\d{1,12}$/.test(timestamp) || !NONCE.test(nonce) || signature.length > 200) return null;
  return { keyId, timestamp, nonce, signature };
}

/** Section 3, steps 2 and 3: inside the window, and signed for exactly this request. */
export function requestIsSigned(secret: Buffer, h: SignedHeaders, p: { method: string; path: string; body: string | Uint8Array; nowS: number }): boolean {
  const ts = Number(h.timestamp);
  if (!Number.isSafeInteger(ts) || Math.abs(p.nowS - ts) > SIGNATURE_WINDOW_S) return false;
  return same(h.signature, signRequest(secret, { method: p.method, path: p.path, timestamp: h.timestamp, nonce: h.nonce, body: p.body }));
}
