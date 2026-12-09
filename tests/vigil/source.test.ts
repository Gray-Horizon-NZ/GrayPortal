import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { bodyHash, HEADERS, signRequest, signResponse, decodeSecret } from "@/lib/vigil/protocol";
import type { WatchDef } from "@/lib/vigil/watches";

// GrayPortal as a Vigil source (SOURCE-PROTOCOL.md sections 3 to 7), with the
// database faked so the checks, the order of answers, the time limit and the
// read-only rule can be tested without one. The queries themselves are in
// watches.ts and run against the real database in CI's build and by hand.

process.env.VIGIL_SOURCE_ENCRYPTION_KEY = "test-only-encryption-key";

const KEY_ID = "aaaaaaaa-0123-4567-8901-23456789abcd";
const SECRET = "testVigilKeyA0123456789NotARealKeyAAAAAAAAA";
const secret = decodeSecret(SECRET)!;

const seen = new Set<string>();
const statements: string[] = [];
let liveKey: string | null = KEY_ID;
const dialect = new PgDialect();

const tx = {
  execute: async (q: Parameters<typeof dialect.sqlToQuery>[0]) => {
    const { sql: text, params } = dialect.sqlToQuery(q);
    statements.push(text);
    if (text.includes("pgp_sym_decrypt")) return { rows: params.includes(liveKey) ? [{ secret: SECRET }] : [] };
    if (text.includes("insert into vigil_nonces")) {
      const k = `${params[0]}:${params[1]}`;
      if (seen.has(k)) return { rows: [] };
      seen.add(k);
      return { rows: [{ key_id: params[0] }] };
    }
    return { rows: [] };
  },
};
vi.mock("@/lib/dal/session", () => ({ withAdminScope: async (_why: string, fn: (t: typeof tx) => unknown) => fn(tx) }));

const { handleReadings, handleWatches } = await import("@/lib/vigil/source");

const watch = (id: string, check: WatchDef["check"], over: Partial<WatchDef> = {}): WatchDef => ({
  id, label: `Test watch ${id}`, severity: "attention", unit: "things",
  help: "A watch that exists only in this test file, to exercise the source.", defaultRule: { above: 1 }, check, ...over,
});

let n = 0;
function signedRequest(method: "GET" | "POST", path: string, body = "", over: { keyId?: string; ts?: number; signWith?: Buffer } = {}) {
  const nonce = `nonce${String(++n).padStart(14, "0")}`;
  const timestamp = String(over.ts ?? Math.floor(Date.now() / 1000));
  const signature = signRequest(over.signWith ?? secret, { method, path, timestamp, nonce, body });
  return {
    nonce,
    request: new Request(`https://portal.test${path}`, {
      method, body: method === "POST" ? body : undefined,
      headers: { [HEADERS.keyId]: over.keyId ?? KEY_ID, [HEADERS.timestamp]: timestamp, [HEADERS.nonce]: nonce, [HEADERS.signature]: signature },
    }),
  };
}
const readings = (ids: string[], over = {}) => signedRequest("POST", "/api/vigil/v1/readings", JSON.stringify({ watchIds: ids }), over);

beforeEach(() => {
  seen.clear();
  statements.length = 0;
  liveKey = KEY_ID;
});

describe("refusing requests (section 3)", () => {
  const ok = [watch("fine-watch", async () => ({ value: 1, detail: "ok" }))];
  const refusals = async (res: Response) => {
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('{"error":"unauthorised"}');
    expect(res.headers.get(HEADERS.signature)).toBeNull();
  };

  it("answers a good request with a signed answer", async () => {
    const { request, nonce } = signedRequest("GET", "/api/vigil/v1/watches");
    const res = await handleWatches(request, ok);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get(HEADERS.signature)).toBe(signResponse(secret, { status: 200, nonce, body: text }));
    const body = JSON.parse(text);
    expect(body.source).toMatchObject({ app: "grayportal" });
    expect(body.watches.map((w: { id: string }) => w.id)).toEqual(["fine-watch"]);
  });
  it("gives the same unsigned 401 for a wrong signature, an unknown key, a revoked key, a stale clock and a replay", async () => {
    await refusals(await handleWatches(signedRequest("GET", "/api/vigil/v1/watches", "", { signWith: decodeSecret("testVigilKeyB0123456789NotARealKeyAAAAAAAAA")! }).request, ok));
    await refusals(await handleWatches(signedRequest("GET", "/api/vigil/v1/watches", "", { keyId: "bbbbbbbb-0123-4567-8901-23456789abcd" }).request, ok));
    await refusals(await handleWatches(signedRequest("GET", "/api/vigil/v1/watches", "", { ts: Math.floor(Date.now() / 1000) - 400 }).request, ok));
    const first = signedRequest("GET", "/api/vigil/v1/watches");
    expect((await handleWatches(first.request.clone(), ok)).status).toBe(200);
    await refusals(await handleWatches(first.request.clone(), ok));
    liveKey = null;
    await refusals(await handleWatches(signedRequest("GET", "/api/vigil/v1/watches").request, ok));
  });
  it("refuses a signature made for another path", async () => {
    const wrong = signedRequest("GET", "/api/vigil/v1/readings").request;
    const moved = new Request("https://portal.test/api/vigil/v1/watches", { headers: wrong.headers });
    await refusals(await handleWatches(moved, ok));
  });
  it("remembers a nonce only after the signature has passed", async () => {
    await handleWatches(signedRequest("GET", "/api/vigil/v1/watches", "", { signWith: decodeSecret("testVigilKeyB0123456789NotARealKeyAAAAAAAAA")! }).request, ok);
    expect(seen.size).toBe(0);
  });
  it("refuses a body over 16 KiB with an unsigned 413, before looking at the key", async () => {
    const big = "x".repeat(17 * 1024);
    const req = new Request("https://portal.test/api/vigil/v1/readings", { method: "POST", body: big });
    const res = await handleReadings(req, ok);
    expect(res.status).toBe(413);
    expect(res.headers.get(HEADERS.signature)).toBeNull();
    expect(statements).toHaveLength(0);
  });
});

describe("readings (section 6)", () => {
  it("answers every id once, in the order asked, and skips an unknown one", async () => {
    const ws = [watch("first-watch", async () => ({ value: 3, detail: "three things" })), watch("second-watch", async () => null)];
    const { request, nonce } = readings(["second-watch", "gone-watch", "first-watch"]);
    const res = await handleReadings(request, ws);
    const text = await res.text();
    expect(res.headers.get(HEADERS.signature)).toBe(signResponse(secret, { status: 200, nonce, body: text }));
    expect(JSON.parse(text).results).toEqual([
      { watchId: "second-watch", status: "ok", reading: null },
      { watchId: "gone-watch", status: "skipped", reason: "unknown" },
      { watchId: "first-watch", status: "ok", reading: { value: 3, detail: "three things" } },
    ]);
  });
  it("fails one watch without the others, and never shows its error text or data", async () => {
    const ws = [
      watch("broken-watch", async () => { throw new Error("select * from clients where name = 'Secret Co'"); }),
      watch("nan-watch", async () => ({ value: Number.NaN, detail: "x" })),
      watch("good-watch", async () => ({ value: 1, detail: "fine" })),
    ];
    const res = await handleReadings(readings(["broken-watch", "nan-watch", "good-watch"]).request, ws);
    const text = await res.text();
    expect(text).not.toContain("Secret Co");
    const results = JSON.parse(text).results;
    expect(results[0]).toEqual({ watchId: "broken-watch", status: "failed", error: "the check couldn't run" });
    expect(results[1].status).toBe("failed");
    expect(results[2].status).toBe("ok");
  });
  it("gives a watch that overruns its time limit a failed answer", async () => {
    const ws = [watch("slow-watch", () => new Promise(() => {}))];
    const res = await handleReadings(readings(["slow-watch"]).request, ws, 50);
    expect(JSON.parse(await res.text()).results[0]).toEqual({ watchId: "slow-watch", status: "failed", error: "took longer than 10 seconds" });
  });
  it("runs every watch in a read-only transaction before its check", async () => {
    let before: string[] = [];
    const ws = [watch("peek-watch", async () => { before = [...statements]; return { value: 0, detail: "none" }; })];
    await handleReadings(readings(["peek-watch"]).request, ws);
    expect(before.at(-2)).toBe("set transaction read only");
  });
  it("keeps a reading to one plain line of at most 500 characters", async () => {
    const ws = [watch("long-watch", async () => ({ value: 1, detail: `line one\nline two ${"y".repeat(600)}` }))];
    const r = JSON.parse(await (await handleReadings(readings(["long-watch"]).request, ws)).text()).results[0];
    expect(r.reading.detail).not.toMatch(/[\n\r]/);
    expect(r.reading.detail.length).toBeLessThanOrEqual(500);
  });
  it("answers a body that isn't the right shape with a signed 400", async () => {
    for (const body of ["not json", JSON.stringify({ watchIds: [] }), JSON.stringify({ watchIds: ["a-b", "a-b"] }), JSON.stringify({ watchIds: ["a-b"], workspace: "x" }), JSON.stringify({ watchIds: ["Bad_Id"] })]) {
      const { request, nonce } = signedRequest("POST", "/api/vigil/v1/readings", body);
      const res = await handleReadings(request, []);
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(res.headers.get(HEADERS.signature)).toBe(signResponse(secret, { status: 400, nonce, body: text }));
    }
  });
  it("covers the body hash the signature is made over", () => {
    expect(bodyHash("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("the watch list (section 5)", () => {
  it("marks a watch unavailable, never failing, when its connection is missing", async () => {
    const ws = [watch("needs-xero", async () => null, { availability: async () => "not_connected" })];
    const res = await handleWatches(signedRequest("GET", "/api/vigil/v1/watches").request, ws);
    expect(JSON.parse(await res.text()).watches[0]).toMatchObject({ id: "needs-xero", available: false, unavailableReason: "not_connected" });
    const read = await handleReadings(readings(["needs-xero"]).request, ws);
    expect(JSON.parse(await read.text()).results[0]).toEqual({ watchId: "needs-xero", status: "skipped", reason: "not_connected" });
  });
});
