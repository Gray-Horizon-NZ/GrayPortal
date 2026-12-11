import { describe, it, expect, beforeEach, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

// What Vigil may ask GrayPortal to do (Vigil SOURCE-PROTOCOL 6c and 6d, ADR-0019, ADR-0031),
// with the database faked as in tools.test.ts: the owner's switch, the fixed shape of the
// one action, the idempotency record, the hourly limit and the audit.

process.env.VIGIL_SOURCE_ENCRYPTION_KEY = "test-only-encryption-key";

const dialect = new PgDialect();
type Row = Record<string, unknown>;
const statements: { text: string; params: unknown[] }[] = [];
const inserted: { table: string; values: Row }[] = [];
let switchOn = true;
let openTask = false;
let logged: Row | null = null;
let recent = 0;

const tx = {
  execute: async (q: Parameters<typeof dialect.sqlToQuery>[0]) => {
    const { sql: text, params } = dialect.sqlToQuery(q);
    statements.push({ text, params });
    if (text.includes("from vigil_source_settings")) return { rows: [{ on: switchOn }] };
    if (text.includes("select status, result from vigil_act_log")) return { rows: logged ? [logged] : [] };
    if (text.includes("count(*)::int as n from vigil_act_log")) return { rows: [{ n: recent }] };
    if (text.includes("select id from tasks where title")) return { rows: openTask ? [{ id: "t1" }] : [] };
    if (text.includes("insert into vigil_act_log")) {
      logged = { status: params[3], result: params[4] };
      return { rows: [{ id: "log1" }] };
    }
    return { rows: [] };
  },
  insert: (table: { [k: symbol]: unknown }) => ({
    values: (values: Row) => {
      inserted.push({ table: String((table as unknown as { _: { name: string } })._?.name ?? "?"), values });
      return { returning: async () => [{ id: "new-task" }] };
    },
  }),
};

vi.mock("@/lib/dal/session", () => ({ withAdminScope: async (_why: string, fn: (t: typeof tx) => unknown) => fn(tx) }));

const { ACTIONS, ACT_LIMIT_PER_HOUR, FOLLOWUP_WATCHES, inputMatches, publishedActionList, runAct } = await import("@/lib/vigil/actions");
const { WATCHES } = await import("@/lib/vigil/watches");
const { validateTool } = await import("@/lib/vigil/tools");

const KEY = "key-1";
const IDEM = "vigil_" + "a".repeat(40);
const req = (over: Record<string, unknown> = {}) => ({
  action: "add_followup_task", input: { watchId: "client-tasks-overdue" }, idempotencyKey: IDEM,
  approval: { name: "Max", channel: "text" as const, at: "2026-12-11T01:00:00.000Z" }, ...over,
});

beforeEach(() => {
  statements.length = 0; inserted.length = 0; switchOn = true; openTask = false; logged = null; recent = 0;
});

describe("what is published (6c)", () => {
  it("nothing while the owner's switch is off, and the one action when it is on", () => {
    expect(publishedActionList(false)).toEqual([]);
    const on = publishedActionList(true);
    expect(on.map((a) => a.name)).toEqual(["add_followup_task", "send_invoice_reminders", "draft_replies_to_waiting_emails"]);
    expect(on[0]!.input).toEqual({ watchId: { type: "enum", values: [...FOLLOWUP_WATCHES] } });
  });

  it("every watch it names is a real watch, and it fits the protocol's rules for a published name", () => {
    const known = new Set(WATCHES.map((w) => w.id));
    for (const id of FOLLOWUP_WATCHES) expect(known.has(id), id).toBe(true);
    for (const a of ACTIONS) {
      expect(validateTool({ ...a, database: true, run: async () => "" } as never, known), a.name).toEqual([]);
    }
    expect(FOLLOWUP_WATCHES.length).toBeLessThanOrEqual(20);
  });

  it("the input must be exactly the published shape, and nothing else", () => {
    const a = ACTIONS[0]!;
    expect(inputMatches(a, { watchId: "deals-gone-quiet" })).toBe(true);
    expect(inputMatches(a, { watchId: "nope" })).toBe(false);
    expect(inputMatches(a, { watchId: "deals-gone-quiet", title: "x" })).toBe(false);
    expect(inputMatches(a, {})).toBe(false);
    expect(inputMatches(a, undefined)).toBe(false);
    expect(inputMatches(a, ["deals-gone-quiet"])).toBe(false);
  });
});

describe("acting (6d)", () => {
  it("adds one task in GrayPortal's own words, and records who approved and how", async () => {
    const r = await runAct(tx as never, KEY, req());
    expect(r).toEqual({ kind: "answer", outcome: { status: "done", result: "Task added to the Gray Horizon list." } });
    const task = inserted.find((i) => "title" in i.values);
    expect(task?.values).toMatchObject({ title: expect.stringMatching(/^Vigil: check /), internalList: "gray_horizon" });
    const log = statements.find((s) => s.text.includes("insert into vigil_act_log"))!;
    expect(JSON.parse(String(log.params[5]))).toEqual({ name: "Max", channel: "text", at: "2026-12-11T01:00:00.000Z" });
    const audit = inserted.filter((i) => "fieldChanges" in i.values);
    expect(audit.length).toBe(2);
    expect(JSON.stringify(audit.at(-1)!.values)).toContain("Max by text at 2026-12-11T01:00:00.000Z");
  });

  it("the words of the task never come from the request", async () => {
    await runAct(tx as never, KEY, req({ input: { watchId: "client-tasks-overdue" } }));
    const title = String(inserted.find((i) => "title" in i.values)!.values.title);
    expect(title.startsWith("Vigil: check ")).toBe(true);
    expect(title).toBe(`Vigil: check ${WATCHES.find((w) => w.id === "client-tasks-overdue")!.label}`.slice(0, 300));
  });

  it("is refused, and does nothing, while the owner's switch is off", async () => {
    switchOn = false;
    const r = await runAct(tx as never, KEY, req());
    expect(r).toEqual({ kind: "answer", outcome: { status: "refused" } });
    expect(inserted.some((i) => "title" in i.values)).toBe(false);
  });

  it("refuses an action it doesn't publish and input that doesn't match", async () => {
    expect((await runAct(tx as never, KEY, req({ action: "delete_everything" }))) as never).toEqual({ kind: "answer", outcome: { status: "refused" } });
    logged = null;
    expect((await runAct(tx as never, KEY, req({ input: { watchId: "uptime-osseus" } }))) as never).toEqual({ kind: "answer", outcome: { status: "refused" } });
    expect(inserted.some((i) => "title" in i.values)).toBe(false);
  });

  it("a task that is already open is not added twice", async () => {
    openTask = true;
    const r = await runAct(tx as never, KEY, req());
    expect(r).toEqual({ kind: "answer", outcome: { status: "already_done", result: "A task for this is already open." } });
    expect(inserted.some((i) => "title" in i.values)).toBe(false);
  });

  it("the same key again gets the first answer back and changes nothing more", async () => {
    await runAct(tx as never, KEY, req());
    const before = inserted.length;
    const again = await runAct(tx as never, KEY, req());
    expect(again).toEqual({ kind: "answer", outcome: { status: "done", result: "Task added to the Gray Horizon list." } });
    expect(inserted.length).toBe(before);
  });

  it("stops at its hourly limit", async () => {
    recent = ACT_LIMIT_PER_HOUR;
    expect(await runAct(tx as never, KEY, req())).toEqual({ kind: "too_many" });
    expect(inserted).toEqual([]);
  });
});
