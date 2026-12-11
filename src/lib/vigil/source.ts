import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { withAdminScope } from "@/lib/dal/session";
import { isRateLimited } from "@/lib/rateLimit";
import {
  PROTOCOL_VERSION, REQUEST_LIMIT_BYTES, REQUESTS_PER_MINUTE, CALL_LIMIT_BYTES, CALLS_PER_MINUTE, HEADERS, decodeSecret, newVigilKey, readHeaders, requestIsSigned, signResponse,
} from "./protocol";
import { ACTIONS, actionsSwitchedOn, publishedActionList, runAct, type ActionDef } from "./actions";
import { argumentsValid, cleanResult, defaultEnv, published, TOOLS, type ToolDef, type ToolEnv } from "./tools";
import { WATCHES, type WatchDef } from "./watches";

// GrayPortal as a Vigil source: the two endpoints (SOURCE-PROTOCOL.md sections
// 3 to 7). The routes in src/app/api/vigil/v1 are one line each. Order, as the
// protocol says: the body (16 KiB at most), the headers, the key, the clock and
// the signature, then the nonce. Every failure up to there is the same unsigned
// 401; after it every answer is signed. Watches only read: each runs in its own
// read-only transaction with a time limit.

/** The same for every key made here, so replacing a key doesn't look like a new business (section 5). */
export const SOURCE_ID = "5f0c7a4e-2b6d-4c1e-9a3f-6d8e1b2c4a70";
export const SOURCE_NAME = "Gray Horizon (GrayPortal)";
export const WATCH_TIME_LIMIT_MS = 10_000;

type Authorised = { keyId: string; secret: Buffer; nonce: string };

const WATCH_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
const readingsBody = z.object({
  watchIds: z.array(z.string().max(60).regex(WATCH_ID)).min(1).max(100).refine((ids) => new Set(ids).size === ids.length),
}).strict();

const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const UNAUTHORISED = () => plain(401, JSON.stringify({ error: "unauthorised" }));

function signed(auth: Authorised, status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  const res = plain(status, text);
  res.headers.set(HEADERS.signature, signResponse(auth.secret, { status, nonce: auth.nonce, body: text }));
  return res;
}

function encryptionKey(): string {
  const key = process.env.VIGIL_SOURCE_ENCRYPTION_KEY;
  if (!key) throw new Error("VIGIL_SOURCE_ENCRYPTION_KEY is not configured");
  return key;
}

/** The body as text, or null when it's over the limit (read no further). */
async function readBody(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Makes a new key and revokes the old one. The code is returned once and never stored. */
export async function makeVigilKey(): Promise<{ keyId: string; code: string }> {
  const key = newVigilKey();
  await withAdminScope("Vigil source: make a connection code", async (tx) => {
    await tx.execute(sql`update vigil_source_keys set revoked_at = now() where revoked_at is null`);
    await tx.execute(sql`insert into vigil_source_keys (key_id, encrypted_secret)
      values (${key.keyId}::uuid, pgp_sym_encrypt(${key.secret}, ${encryptionKey()}))`);
  });
  return { keyId: key.keyId, code: key.code };
}

/** Section 3. Null for anything that isn't a fresh request signed with the live key. */
export async function authorise(request: Request, body: string, now: Date = new Date()): Promise<Authorised | null> {
  const h = readHeaders(request.headers);
  if (!h) return null;
  const secretText = await withAdminScope("Vigil source: find the key", async (tx) => {
    const r = await tx.execute<{ secret: string }>(sql`
      select pgp_sym_decrypt(encrypted_secret, ${encryptionKey()}) as secret
      from vigil_source_keys where key_id = ${h.keyId}::uuid and revoked_at is null`);
    return r.rows[0]?.secret ?? null;
  });
  if (!secretText) return null;
  const secret = decodeSecret(secretText);
  if (!secret) return null;
  const path = new URL(request.url).pathname;
  if (!requestIsSigned(secret, h, { method: request.method, path, body, nowS: Math.floor(now.getTime() / 1000) })) return null;
  // Remembered only now the signature has passed, so nobody can use up nonces without the key
  const fresh = await withAdminScope("Vigil source: remember the nonce", async (tx) => {
    await tx.execute(sql`delete from vigil_nonces where seen_at < now() - interval '11 minutes'`);
    const r = await tx.execute(sql`insert into vigil_nonces (key_id, nonce) values (${h.keyId}, ${h.nonce}) on conflict do nothing returning key_id`);
    return r.rows.length === 1;
  });
  if (!fresh) {
    console.warn("[security] vigil_replay_refused");
    return null;
  }
  return { keyId: h.keyId, secret, nonce: h.nonce };
}

type Handler = (auth: Authorised, body: string) => Promise<Response>;

/** Tool calls have their own size limit and count a minute (section 6b), so an investigation can't starve readings. */
type Limits = { bodyBytes: number; perMinute: number; bucket: string };
const READ_LIMITS: Limits = { bodyBytes: REQUEST_LIMIT_BYTES, perMinute: REQUESTS_PER_MINUTE, bucket: "vigil" };
const CALL_LIMITS: Limits = { bodyBytes: CALL_LIMIT_BYTES, perMinute: CALLS_PER_MINUTE, bucket: "vigil-call" };

async function serve(request: Request, handler: Handler, limits: Limits = READ_LIMITS): Promise<Response> {
  const body = await readBody(request, limits.bodyBytes);
  if (body === null) return plain(413, JSON.stringify({ error: "too_large" }));
  let auth: Authorised | null;
  try {
    auth = await authorise(request, body);
  } catch (err) {
    console.error("[vigil] couldn't check a request", err);
    return plain(500, JSON.stringify({ error: "failed" }));
  }
  if (!auth) return UNAUTHORISED();
  if (isRateLimited(`${limits.bucket}:${auth.keyId}`, limits.perMinute, 60_000)) return signed(auth, 429, { error: "too_many" });
  try {
    return await handler(auth, body);
  } catch (err) {
    console.error("[vigil] source request failed", err);
    return plain(500, JSON.stringify({ error: "failed" }));
  }
}

/** Each watch's availability, read-only. */
async function availabilityOf(w: WatchDef): Promise<"not_connected" | null> {
  if (!w.availability) return null;
  return withAdminScope("Vigil source: is a watch available", async (tx) => {
    await tx.execute(sql`set transaction read only`);
    return w.availability!(tx);
  });
}

/** GET /api/vigil/v1/watches (section 5). */
export async function handleWatches(request: Request, watches: readonly WatchDef[] = WATCHES): Promise<Response> {
  return serve(request, async (auth) => {
    const list = await Promise.all(watches.map(async (w) => {
      const reason = await availabilityOf(w);
      return {
        id: w.id, label: w.label, severity: w.severity, help: w.help, unit: w.unit, defaultRule: w.defaultRule,
        available: reason === null, ...(reason ? { unavailableReason: reason } : {}),
      };
    }));
    return signed(auth, 200, { protocol: PROTOCOL_VERSION, source: { app: "grayportal", id: SOURCE_ID, name: SOURCE_NAME }, watches: list });
  });
}

type Result =
  | { watchId: string; status: "ok"; reading: { value: number; detail: string } | null }
  | { watchId: string; status: "skipped"; reason: "unknown" | "not_connected" }
  | { watchId: string; status: "failed"; error: string };

const oneLine = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);

/** One watch: read-only, under its own time limit. A throw or a timeout fails this watch alone (FR-08). */
export async function runWatch(w: WatchDef, now: Date, limitMs = WATCH_TIME_LIMIT_MS): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reason = await availabilityOf(w);
    if (reason) return { watchId: w.id, status: "skipped", reason };
    const run = withAdminScope(`Vigil source: read ${w.id}`, async (tx) => {
      await tx.execute(sql`set transaction read only`);
      await tx.execute(sql`set local statement_timeout = '9s'`);
      return w.check(tx, now);
    });
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("took longer than 10 seconds")), limitMs); });
    const reading = await Promise.race([run, timeout]);
    if (reading === null) return { watchId: w.id, status: "ok", reading: null };
    if (!Number.isFinite(reading.value)) return { watchId: w.id, status: "failed", error: "returned a value that isn't a number" };
    return { watchId: w.id, status: "ok", reading: { value: reading.value, detail: oneLine(reading.detail, 500) } };
  } catch (err) {
    console.error(`[vigil] watch ${w.id} failed`, err);
    // Our own wording only: never the query or the data (section 6)
    return { watchId: w.id, status: "failed", error: err instanceof Error && err.message === "took longer than 10 seconds" ? err.message : "the check couldn't run" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** POST /api/vigil/v1/readings (section 6). */
export async function handleReadings(request: Request, watches: readonly WatchDef[] = WATCHES, limitMs = WATCH_TIME_LIMIT_MS): Promise<Response> {
  return serve(request, async (auth, body) => {
    if (request.method !== "POST") return signed(auth, 400, { error: "bad_request" });
    let parsed;
    try {
      parsed = readingsBody.safeParse(JSON.parse(body));
    } catch {
      parsed = null;
    }
    if (!parsed?.success) return signed(auth, 400, { error: "bad_request" });
    const byId = new Map(watches.map((w) => [w.id, w]));
    const now = new Date();
    const results: Result[] = [];
    // One at a time and in the order asked: a small database, and the answer must match the request
    for (const id of parsed.data.watchIds) {
      const w = byId.get(id);
      results.push(w ? await runWatch(w, now, limitMs) : { watchId: id, status: "skipped", reason: "unknown" });
    }
    return signed(auth, 200, { protocol: PROTOCOL_VERSION, at: now.toISOString(), results });
  });
}

/** The tools whose watches can run now: a tool for a watch that needs Xero isn't published until Xero is connected. */
async function toolsAvailable(tools: readonly ToolDef[], watches: readonly WatchDef[]): Promise<ToolDef[]> {
  const ok = new Map<string, boolean>();
  await Promise.all(watches.map(async (w) => ok.set(w.id, (await availabilityOf(w)) === null)));
  return tools.filter((t) => t.watchIds.some((id) => ok.get(id) === true));
}

/** GET /api/vigil/v1/tools (section 6a). Read-only by construction. */
export async function handleTools(request: Request, tools: readonly ToolDef[] = TOOLS, watches: readonly WatchDef[] = WATCHES): Promise<Response> {
  return serve(request, async (auth) => signed(auth, 200, { protocol: PROTOCOL_VERSION, tools: (await toolsAvailable(tools, watches)).map(published) }));
}

const callBody = z.object({ tool: z.string().max(60), input: z.unknown() }).strict();

/** Runs one tool under the same limits as a watch: read-only, 9 seconds in the database and 10 on the clock. */
async function runTool(t: ToolDef, env: ToolEnv, input: Record<string, unknown>, limitMs: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("took longer than 10 seconds")), limitMs); });
  try {
    const work = t.database
      ? withAdminScope(`Vigil source: tool ${t.name}`, async (tx) => {
          await tx.execute(sql`set transaction read only`);
          await tx.execute(sql`set local statement_timeout = '9s'`);
          return t.run(tx, env, input);
        })
      : t.run(env, input);
    work.catch(() => {});
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** POST /api/vigil/v1/call (section 6b): one published tool, read-only, 10 seconds, text out. */
export async function handleCall(
  request: Request, tools: readonly ToolDef[] = TOOLS, watches: readonly WatchDef[] = WATCHES, opts: { limitMs?: number; env?: ToolEnv } = {},
): Promise<Response> {
  return serve(request, async (auth, body) => {
    if (request.method !== "POST") return signed(auth, 400, { error: "bad_request" });
    let parsed;
    try {
      parsed = callBody.safeParse(JSON.parse(body));
    } catch {
      parsed = null;
    }
    if (!parsed?.success) return signed(auth, 400, { error: "bad_request" });
    const { tool: name, input } = parsed.data;
    const tool = (await toolsAvailable(tools, watches)).find((t) => t.name === name);
    if (!tool || !argumentsValid(tool.input, input)) return signed(auth, 200, { protocol: PROTOCOL_VERSION, tool: name, status: "refused" });
    try {
      const result = await runTool(tool, opts.env ?? defaultEnv(new Date()), input, opts.limitMs ?? WATCH_TIME_LIMIT_MS);
      return signed(auth, 200, { protocol: PROTOCOL_VERSION, tool: tool.name, status: "ok", result: cleanResult(String(result)) });
    } catch (err) {
      console.error(`[vigil] tool ${tool.name} failed`, err);
      // Our own wording only: never the query or the data (section 6)
      return signed(auth, 200, { protocol: PROTOCOL_VERSION, tool: tool.name, status: "failed", error: err instanceof Error && err.message === "took longer than 10 seconds" ? err.message : "the look-up couldn't run" });
    }
  }, CALL_LIMITS);
}

/** Section 6d: an act body is at most 4 KiB, and acts have their own rate limit. */
const ACT_LIMIT_BYTES = 4 * 1024;
const ACTS_PER_MINUTE = 30;
const actBody = z.object({
  action: z.string().max(60),
  input: z.unknown().optional(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  approval: z.union([
    z.null(),
    z.object({ name: z.string().min(1).max(60), channel: z.enum(["text", "app"]), at: z.string().max(40) }),
  ]),
}).passthrough();

/** GET /api/vigil/v1/actions (section 6c). Empty unless the owner has switched actions on. */
export async function handleActions(request: Request, defs: readonly ActionDef[] = ACTIONS): Promise<Response> {
  return serve(request, async (auth) => {
    const on = await withAdminScope("Vigil source: is Vigil allowed to act", async (tx) => {
      await tx.execute(sql`set transaction read only`);
      return actionsSwitchedOn(tx);
    });
    return signed(auth, 200, { protocol: PROTOCOL_VERSION, actions: publishedActionList(on, defs) });
  });
}

/** POST /api/vigil/v1/act (section 6d). Only the four named fields are read. */
export async function handleAct(request: Request, defs: readonly ActionDef[] = ACTIONS): Promise<Response> {
  return serve(request, async (auth, body) => {
    if (request.method !== "POST") return signed(auth, 400, { error: "bad_request" });
    let parsed;
    try {
      parsed = actBody.safeParse(JSON.parse(body));
    } catch {
      parsed = null;
    }
    if (!parsed?.success) return signed(auth, 400, { error: "bad_request" });
    const { action, input, idempotencyKey, approval } = parsed.data;
    const reply = await withAdminScope("Vigil source: act", (tx) => runAct(tx, auth.keyId, { action, input, idempotencyKey, approval }, defs));
    if (reply.kind === "too_many") return signed(auth, 429, { error: "too_many" });
    return signed(auth, 200, { protocol: PROTOCOL_VERSION, action: action.slice(0, 60), ...reply.outcome });
  }, { bodyBytes: ACT_LIMIT_BYTES, perMinute: ACTS_PER_MINUTE, bucket: "vigil-act" });
}
