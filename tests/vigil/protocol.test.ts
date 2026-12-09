import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import vectors from "./v1-vectors.json";
import { bodyHash, decodeSecret, newVigilKey, readHeaders, requestIsSigned, signRequest, signResponse } from "@/lib/vigil/protocol";
import { oneWorkingDayBefore } from "@/lib/vigil/watches";

// The wire format, against the test vectors Vigil publishes (a copy of
// code/vigil/src/protocol/v1-vectors.json: if the two differ, one side has moved).

const secret = decodeSecret(vectors.secret)!;

describe("Vigil source protocol v1 vectors", () => {
  it("decodes the vector secret", () => {
    expect(secret).not.toBeNull();
  });
  for (const r of vectors.requests) {
    it(`signs "${r.name}" exactly as Vigil does`, () => {
      expect(bodyHash(r.body)).toBe(r.bodySha256);
      expect(signRequest(secret, r)).toBe(r.signature);
    });
  }
  for (const r of vectors.responses) {
    it(`signs the response "${r.name}" exactly as Vigil does`, () => {
      expect(signResponse(secret, r)).toBe(r.signature);
    });
  }
});

describe("checking a request", () => {
  const r = vectors.requests[0];
  const h = { keyId: vectors.keyId, timestamp: r.timestamp, nonce: r.nonce, signature: r.signature };
  const p = { method: r.method, path: r.path, body: r.body, nowS: Number(r.timestamp) };

  it("accepts a request signed for exactly this method, path and body", () => {
    expect(requestIsSigned(secret, h, p)).toBe(true);
  });
  it("refuses another path, another method or a changed body", () => {
    expect(requestIsSigned(secret, h, { ...p, path: "/api/vigil/v1/readings" })).toBe(false);
    expect(requestIsSigned(secret, h, { ...p, method: "POST" })).toBe(false);
    expect(requestIsSigned(secret, h, { ...p, body: "{}" })).toBe(false);
  });
  it("refuses a clock more than 300 seconds out, either way", () => {
    expect(requestIsSigned(secret, h, { ...p, nowS: p.nowS + 301 })).toBe(false);
    expect(requestIsSigned(secret, h, { ...p, nowS: p.nowS - 301 })).toBe(false);
    expect(requestIsSigned(secret, h, { ...p, nowS: p.nowS + 300 })).toBe(true);
  });
  it("reads only well-formed headers", () => {
    const get = (m: Record<string, string>) => ({ get: (n: string) => m[n] ?? null });
    const ok = { "vigil-key-id": h.keyId, "vigil-timestamp": h.timestamp, "vigil-nonce": h.nonce, "vigil-signature": h.signature };
    expect(readHeaders(get(ok))).toEqual(h);
    expect(readHeaders(get({ ...ok, "vigil-key-id": "nope" }))).toBeNull();
    expect(readHeaders(get({ ...ok, "vigil-nonce": "short" }))).toBeNull();
    expect(readHeaders(get({ ...ok, "vigil-signature": "" }))).toBeNull();
  });
});

describe("a new key", () => {
  it("is a GrayPortal code carrying a UUID and 32 random bytes", () => {
    const k = newVigilKey();
    expect(k.code).toBe(`vigil1.grayportal.${k.keyId}.${k.secret}`);
    expect(decodeSecret(k.secret)).toHaveLength(32);
    expect(newVigilKey().secret).not.toBe(k.secret);
    expect(createHash("sha256").update(k.secret).digest("hex")).toHaveLength(64);
  });
});

describe("one working day before", () => {
  const nz = (iso: string) => new Date(iso);
  it("is the day before in the week", () => {
    // Wed 9 Dec 2026, midday NZ
    expect(oneWorkingDayBefore(nz("2026-12-09T00:00:00Z")).toISOString()).toBe("2026-12-08T00:00:00.000Z");
  });
  it("skips the weekend", () => {
    // Mon 7 Dec 2026, midday NZ: one working day back is Friday 4 Dec
    expect(oneWorkingDayBefore(nz("2026-12-07T00:00:00Z")).toISOString()).toBe("2026-12-04T00:00:00.000Z");
  });
});
