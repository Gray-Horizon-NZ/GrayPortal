import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { HEADERS, signRequest, signResponse, decodeSecret } from "@/lib/vigil/protocol";
import type { ToolDef } from "@/lib/vigil/tools";
import type { WatchDef } from "@/lib/vigil/watches";

// GrayPortal's investigation tools for Vigil (SOURCE-PROTOCOL.md 6a and 6b,
// ADR-0016, THREAT-MODEL C-112 to C-116), with the database faked as in
// source.test.ts. What the real queries return is checked by hand and in the
// build; what is checked here is the protocol around them, the wording of
// their answers, and that no query touches a column that holds a name,
// an address, a subject or free text.

process.env.VIGIL_SOURCE_ENCRYPTION_KEY = "test-only-encryption-key";

const KEY_ID = "aaaaaaaa-0123-4567-8901-23456789abcd";
const SECRET = "testVigilKeyA0123456789NotARealKeyAAAAAAAAA";
const secret = decodeSecret(SECRET)!;

const seen = new Set<string>();
const statements: string[] = [];
const dialect = new PgDialect();
let xeroConnected = true;
/** Rows the faked database answers a tool's query with, by a phrase in its SQL */
let answers: [string, Record<string, unknown>[]][] = [];

const tx = {
  execute: async (q: Parameters<typeof dialect.sqlToQuery>[0]) => {
    const { sql: text, params } = dialect.sqlToQuery(q);
    statements.push(text);
    if (text.includes("pgp_sym_decrypt")) return { rows: params.includes(KEY_ID) ? [{ secret: SECRET }] : [] };
    if (text.includes("insert into vigil_nonces")) {
      const k = `${params[0]}:${params[1]}`;
      if (seen.has(k)) return { rows: [] };
      seen.add(k);
      return { rows: [{ key_id: params[0] }] };
    }
    if (text.includes("from xero_connections")) return { rows: [{ n: xeroConnected ? 1 : 0 }] };
    for (const [phrase, rows] of answers) if (text.includes(phrase)) return { rows };
    return { rows: [] };
  },
};
vi.mock("@/lib/dal/session", () => ({ withAdminScope: async (_why: string, fn: (t: typeof tx) => unknown) => fn(tx) }));

const { handleCall, handleTools } = await import("@/lib/vigil/source");
const { TOOLS, argumentsValid, cleanResult, validateTool } = await import("@/lib/vigil/tools");
const { DETAIL_TOOL_NAMES } = await import("@/lib/vigil/tools-detail");
const { WATCHES } = await import("@/lib/vigil/watches");
const { UPTIME_TARGETS } = await import("@/config/uptime");

let n = 0;
function signed(method: "GET" | "POST", path: string, body = "", over: { keyId?: string; signWith?: Buffer; signPath?: string } = {}) {
  const nonce = `nonce${String(++n).padStart(14, "0")}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signRequest(over.signWith ?? secret, { method, path: over.signPath ?? path, timestamp, nonce, body });
  return {
    nonce,
    request: new Request(`https://portal.test${path}`, {
      method, body: method === "POST" ? body : undefined,
      headers: { [HEADERS.keyId]: over.keyId ?? KEY_ID, [HEADERS.timestamp]: timestamp, [HEADERS.nonce]: nonce, [HEADERS.signature]: signature },
    }),
  };
}
const call = (tool: string, input: unknown = {}, over = {}) => signed("POST", "/api/vigil/v1/call", JSON.stringify({ tool, input }), over);

const NOW = new Date("2026-12-09T03:00:00Z");
const env = (probe: (url: string) => Promise<number | "error">) => ({ now: NOW, probe });
const run = async (name: string, input: unknown = {}, o: { tools?: readonly ToolDef[]; watches?: readonly WatchDef[]; limitMs?: number; probe?: (u: string) => Promise<number | "error"> } = {}) => {
  const { request, nonce } = call(name, input);
  const res = await handleCall(request, o.tools ?? TOOLS, o.watches ?? WATCHES, { limitMs: o.limitMs, env: env(o.probe ?? (async () => 200)) });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text), signed: res.headers.get(HEADERS.signature) === signResponse(secret, { status: res.status, nonce, body: text }) };
};

beforeEach(() => {
  seen.clear();
  statements.length = 0;
  xeroConnected = true;
  answers = [];
});

describe("GET /api/vigil/v1/tools (6a)", () => {
  it("publishes every tool whose watches can run, signed, without anything that runs", async () => {
    const { request, nonce } = signed("GET", "/api/vigil/v1/tools");
    const res = await handleTools(request);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get(HEADERS.signature)).toBe(signResponse(secret, { status: 200, nonce, body: text }));
    const body = JSON.parse(text);
    // Xero is connected in this test, so every tool is offered
    expect(body.tools.map((t: { name: string }) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    expect(body.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(["overdue_invoices_summary", "overdue_client_tasks_summary", "quiet_deals_summary", "waiting_emails_summary", "uptime_recheck"]));
    for (const t of body.tools) expect(Object.keys(t).sort()).toEqual(["description", "input", "name", "watchIds"]);
    expect(body.tools.find((t: { name: string }) => t.name === "uptime_recheck").input).toEqual({ site: { type: "enum", values: UPTIME_TARGETS.map((t: { id: string }) => t.id) } });
  });

  it("does not publish the invoice tool until Xero is connected", async () => {
    xeroConnected = false;
    const res = await handleTools(signed("GET", "/api/vigil/v1/tools").request);
    const names = JSON.parse(await res.text()).tools.map((t: { name: string }) => t.name);
    expect(names).not.toContain("overdue_invoices_summary");
    expect(names).toContain("quiet_deals_summary");
  });
});

describe("POST /api/vigil/v1/call (6b)", () => {
  it("runs a tool read-only and answers signed", async () => {
    answers = [["group by 1", [{ band: "1 to 7 days", n: 2, owing: "1500.40" }, { band: "over 30 days", n: 1, owing: "9200" }]], ["max(last_synced_at)", [{ at: "2026-12-09T01:00:00Z" }]]];
    const r = await run("overdue_invoices_summary");
    expect(r).toMatchObject({ status: 200, signed: true, body: { protocol: 1, tool: "overdue_invoices_summary", status: "ok" } });
    expect(r.body.result).toBe([
      "Late 1 to 7 days: 2 invoices, NZ$1,500 owing.",
      "Late 8 to 30 days: 0 invoices, NZ$0 owing.",
      "Late over 30 days: 1 invoice, NZ$9,200 owing.",
      "Xero was last read 2 hours ago.",
    ].join("\n"));
    expect(statements).toContain("set transaction read only");
    expect(statements.some((s) => s.includes("statement_timeout"))).toBe(true);
  });

  it("describes the other database tools with counts, amounts and ages only", async () => {
    answers = [["from tasks", [{ d1: 2, d2: 1, d3: 0, unassigned: 1, high: 2, clients: 2 }]]];
    expect((await run("overdue_client_tasks_summary")).body.result).toBe(
      "Late 1 to 3 days: 2 tasks. Late 4 to 14 days: 1 task. Late over 14 days: 0 tasks.\n1 with nobody assigned, 2 high priority, across 2 clients.");

    answers = [["from deals d", [{ stage: "Proposal", n: 2, value: "12000", quiet: 21 }, { stage: "Identified", n: 1, value: "0", quiet: 15 }]]];
    expect((await run("quiet_deals_summary")).body.result).toBe([
      "3 open deals past the next action date, worth NZ$12,000 together.",
      "Proposal: 2 deals, NZ$12,000, the longest quiet 21 days.",
      "Identified: 1 deal, NZ$0, the longest quiet 15 days.",
    ].join("\n"));
    answers = [["from deals d", []]];
    expect((await run("quiet_deals_summary")).body.result).toBe("No open deals are past their next action date.");

    answers = [["count(distinct e.contact_id)", [{ a: 1, b: 2, c: 0, contacts: 3 }]], ["max(sent_at) filter", [{ inbound: "2026-12-09T02:30:00Z", outbound: "2026-12-07T03:00:00Z" }]]];
    expect((await run("waiting_emails_summary")).body.result).toBe([
      "Waiting over a working day: 1 email up to 3 days old, 2 emails 3 to 8 days old, 0 emails older, from 3 contacts.",
      "The last email received arrived 30 minutes ago; the last one sent went 2 days ago.",
    ].join("\n"));
  });

  it("rechecks one watched address with no transaction open, and says only the kind of status", async () => {
    const before = statements.length;
    const up = await run("uptime_recheck", { site: "grayhorizon" }, { probe: async () => 200 });
    expect(up.body.result).toMatch(/^Gray Horizon website answered with status 200 \(success\) in \d+ milliseconds\.$/);
    expect((await run("uptime_recheck", { site: "apex" }, { probe: async () => 503 })).body.result).toMatch(/status 503 \(server error\)/);
    expect((await run("uptime_recheck", { site: "vigil" }, { probe: async () => "error" })).body.result).toBe("Vigil did not answer within 4.5 seconds.");
    expect(statements.slice(before).filter((s) => s.includes("statement_timeout"))).toEqual([]);
  });

  it("the address comes from config: a site that isn't listed is refused, never opened", async () => {
    const probe = vi.fn(async () => 200 as const);
    for (const site of ["https://evil.example/", "localhost", "grayhorizon.nz", "GRAYHORIZON", ""]) {
      const r = await run("uptime_recheck", { site }, { probe });
      expect(r.body.status).toBe("refused");
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown tool", "delete_everything", {}],
    ["arguments where none are taken", "quiet_deals_summary", { limit: 5 }],
    ["a workspace-style argument", "quiet_deals_summary", { workspaceId: "x" }],
    ["a missing argument", "uptime_recheck", {}],
    ["a wrong kind of argument", "uptime_recheck", { site: 7 }],
    ["arguments that aren't an object", "quiet_deals_summary", [1]],
    ["a prototype key", "quiet_deals_summary", JSON.parse('{"__proto__": 1}')],
  ])("refuses %s, with no result", async (_why, name, input) => {
    const r = await run(name, input);
    expect(r).toMatchObject({ status: 200, signed: true, body: { status: "refused" } });
    expect(r.body).not.toHaveProperty("result");
  });

  it("refuses the invoice tool while Xero isn't connected", async () => {
    xeroConnected = false;
    expect((await run("overdue_invoices_summary")).body.status).toBe("refused");
  });

  it("C-113: a tool that throws is 'failed' in GrayPortal's words; the data in the error never leaves", async () => {
    const boom: ToolDef = { name: "boom_tool", description: "A test tool that always throws.", watchIds: ["client-tasks-overdue"], input: {}, database: true, run: async () => { throw new Error("select * from clients where name = 'Secret Co'"); } };
    const r = await run("boom_tool", {}, { tools: [boom] });
    expect(r.body).toEqual({ protocol: 1, tool: "boom_tool", status: "failed", error: "the look-up couldn't run" });
    expect(r.text).not.toContain("Secret Co");
  });

  it("FR-08, C-114: a tool that overruns its time limit fails, and a long result is cut to 2,000 characters", async () => {
    const slow: ToolDef = { name: "slow_tool", description: "A test tool that never finishes in time.", watchIds: ["client-tasks-overdue"], input: {}, database: true, run: () => new Promise(() => {}) };
    expect((await run("slow_tool", {}, { tools: [slow], limitMs: 30 })).body).toMatchObject({ status: "failed", error: "took longer than 10 seconds" });
    const huge: ToolDef = { name: "huge_tool", description: "A test tool that returns far too much.", watchIds: ["client-tasks-overdue"], input: {}, database: true, run: async () => "x".repeat(5_000) };
    expect((await run("huge_tool", {}, { tools: [huge] })).body.result).toHaveLength(2_000);
    expect(cleanResult("line one\u0007\nline two\u0000")).toBe("line one \nline two");
    expect(cleanResult("a\n\n\n\n\nb")).toBe("a\n\nb");
  });

  it("answers a body with other fields, or the wrong shape, with a signed 400", async () => {
    for (const body of ['{"tool":"uptime_recheck","input":{},"workspace":"x"}', "{ not json", '{"input":{}}']) {
      const { request, nonce } = signed("POST", "/api/vigil/v1/call", body);
      const res = await handleCall(request, TOOLS, WATCHES);
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(res.headers.get(HEADERS.signature)).toBe(signResponse(secret, { status: 400, nonce, body: text }));
    }
  });

  it("gives the same unsigned 401 for a wrong secret, an unknown key and a signature for another path", async () => {
    const texts = new Set<string>();
    for (const over of [
      { signWith: decodeSecret("testVigilKeyB0123456789NotARealKeyAAAAAAAAA")! },
      { keyId: "bbbbbbbb-0123-4567-8901-23456789abcd" },
      { signPath: "/api/vigil/v1/tools" },
    ]) {
      const res = await handleCall(call("uptime_recheck", { site: "vigil" }, over).request, TOOLS, WATCHES);
      expect(res.status).toBe(401);
      expect(res.headers.get(HEADERS.signature)).toBeNull();
      texts.add(await res.text());
    }
    expect(texts.size).toBe(1);
  });

  it("answers 413 for a body over 4 KiB before looking at the key", async () => {
    const req = new Request("https://portal.test/api/vigil/v1/call", { method: "POST", body: JSON.stringify({ tool: "x", input: { pad: "y".repeat(5_000) } }) });
    const res = await handleCall(req, TOOLS, WATCHES);
    expect(res.status).toBe(413);
    expect(res.headers.get(HEADERS.signature)).toBeNull();
    expect(statements).toHaveLength(0);
  });
});

describe("what a tool declares (ADR-0016)", () => {
  it("every tool is valid, uniquely named, and tied to watches that exist", () => {
    const known = new Set(WATCHES.map((w) => w.id));
    for (const t of TOOLS) expect(validateTool(t, known), t.name).toEqual([]);
    expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length);
  });

  it("C-115: a bad declaration is caught", () => {
    const base = { name: "a_tool", description: "A test tool for the validator.", watchIds: ["client-tasks-overdue"], input: {}, database: true as const, run: async () => "" };
    const known = new Set(["client-tasks-overdue"]);
    expect(validateTool(base, known)).toEqual([]);
    expect(validateTool({ ...base, name: "BadName" }, known)).not.toEqual([]);
    expect(validateTool({ ...base, watchIds: ["no-such-watch"] }, known)).not.toEqual([]);
    expect(validateTool({ ...base, input: { workspaceId: { type: "boolean" } } }, known)).not.toEqual([]);
    expect(validateTool({ ...base, input: { n: { type: "integer" } } }, known)).not.toEqual([]);
    expect(argumentsValid({}, {})).toBe(true);
    expect(argumentsValid({ n: { type: "integer", min: 1, max: 3 } }, { n: 2 })).toBe(true);
    expect(argumentsValid({ n: { type: "integer", min: 1, max: 3 } }, { n: 4 })).toBe(false);
  });

  it("Vigil ADR-0030: the detail tools may name a client, deal or subject, but never read an address, a phone number, a message body, a note or a credential", async () => {
    answers = [];
    const never = /(from_address|to_addresses|snippet|html_body|\bbody\b|\bnotes\b|phone|\bemail\b|password|secret|credential|xero_contact_id|tenant_id)/i;
    const detail = TOOLS.filter((x) => (DETAIL_TOOL_NAMES as readonly string[]).includes(x.name));
    expect(detail.map((t) => t.name).sort()).toEqual([...DETAIL_TOOL_NAMES].sort());
    for (const t of detail) {
      statements.length = 0;
      const given = Object.fromEntries(Object.entries(t.input).map(([k, a]) => [k, a.type === "integer" || a.type === "number" ? a.min : false]));
      await run(t.name, given);
      const sql = statements.filter((s) => /^\s*(select|with)/i.test(s) && !s.includes("pgp_sym") && !s.includes("xero_connections")).join("\n");
      expect(sql.length, t.name).toBeGreaterThan(0);
      expect(sql, t.name).not.toMatch(never);
    }
  });

  it("the detail tools answer in plain lines with the names they were given, and say so when there is nothing", async () => {
    answers = [["from xero_invoices i left join clients", [{ who: "Totara Plumbing", number: "INV-0042", owing: "1840.00", late: 21 }]]];
    const r = await run("overdue_invoices_detail", { limit: 5 });
    expect(JSON.stringify(r)).toContain("Totara Plumbing, INV-0042, NZ$1,840 owing, 21 days late.");
    answers = [];
    expect(JSON.stringify(await run("quiet_deals_detail", { limit: 5 }))).toContain("No open deals are past their next action date.");
  });

  it("C-113: no tool's query reads a column that holds a name, an address, a subject or free text", async () => {
    // Every database tool, run once against the fake, then its SQL read as text
    answers = [];
    const forbidden = /\b(contact_name|from_address|to_addresses|subject|snippet|title|next_action\b|tenant_name|invoice_number|tenant_id|xero_contact_id|nextaction|first_name|last_name|email\b|phone|\bname\b|description|notes?\b|body|payload)\b/i;
    // The detail tools (Vigil ADR-0030) name things on purpose; they have their own, stricter test below
    for (const t of TOOLS.filter((x) => x.database && !(DETAIL_TOOL_NAMES as readonly string[]).includes(x.name))) {
      statements.length = 0;
      // A valid argument for each, so the tool runs at all
      const given = Object.fromEntries(Object.entries(t.input).map(([k, a]) => [k, a.type === "integer" || a.type === "number" ? a.min : a.type === "enum" ? a.values[0] : false]));
      await run(t.name, given);
      const sql = statements.filter((s) => /^\s*(select|with)/i.test(s) && !s.includes("pgp_sym") && !s.includes("xero_connections")).join("\n");
      expect(sql.length, t.name).toBeGreaterThan(0);
      expect(sql, t.name).not.toMatch(forbidden);
    }
  });
});
