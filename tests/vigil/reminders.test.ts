import { describe, it, expect, beforeEach, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

// The payment-reminder action (Vigil ADR-0031): sent from the owner's Gmail, from a fixed
// template, Xero read-only. Database, Xero and Gmail are faked.

const dialect = new PgDialect();
type Row = Record<string, unknown>;
let overdue: Row[] = [];
let recentTo = new Set<string>();
const inserted: Row[] = [];
const sentMails: { to: string; subject: string; bodyText: string }[] = [];
let addresses: Map<string, string> | null = new Map();
let gmailOn = true;
let gmailThrowsAt = -1;

const tx = {
  execute: async (q: Parameters<typeof dialect.sqlToQuery>[0]) => {
    const { sql: text, params } = dialect.sqlToQuery(q);
    if (text.includes("from xero_invoices")) return { rows: overdue };
    if (text.includes("from emails")) return { rows: recentTo.has(String(params[1])) ? [{}] : [] };
    return { rows: [] };
  },
  insert: () => ({ values: (v: Row) => { inserted.push(v); return { returning: async () => [{ id: "e1" }] }; } }),
};

vi.mock("@/lib/dal/session", () => ({ withAdminScope: async (_w: string, fn: (t: typeof tx) => unknown) => fn(tx) }));
vi.mock("@/lib/xero/adapter", () => ({ fetchXeroContactEmails: async () => addresses }));
vi.mock("@/lib/google/gmailAdapter", () => ({
  sendGmail: async (o: { to: string; subject: string; bodyText: string }) => {
    if (!gmailOn) return null;
    if (sentMails.length === gmailThrowsAt) throw new Error("boom");
    sentMails.push(o);
    return { gmailMessageId: `m${sentMails.length}`, gmailThreadId: "t", from: "owner@example.com", sentAt: new Date() };
  },
}));

const { sendInvoiceReminders, reminderEmail, REMINDER_MAX_PEOPLE } = await import("@/lib/vigil/actions-reminders");

const inv = (contactId: string, number: string, over: Row = {}) => ({ contactId, contactName: `Client ${contactId}`, number, due: "100.5", dueDate: "2026-11-01", ...over });

beforeEach(() => {
  overdue = []; recentTo = new Set(); inserted.length = 0; sentMails.length = 0; addresses = new Map(); gmailOn = true; gmailThrowsAt = -1;
});

describe("the reminder wording", () => {
  it("is fixed, one invoice or several, and plain text", () => {
    const one = reminderEmail("Acme", [{ number: "INV-1", amountDue: 1200, dueDate: "2026-12-03" }]);
    expect(one.subject).toBe("Payment reminder: invoice INV-1");
    expect(one.body).toContain("INV-1: NZ$1,200.00 was due on 3 Dec 2026");
    expect(one.body).toContain("Kind regards,\nGray Horizon");
    const many = reminderEmail("Acme", [{ number: "A", amountDue: 1, dueDate: "2026-12-03" }, { number: "B", amountDue: 2, dueDate: "2026-12-04" }]);
    expect(many.subject).toBe("Payment reminder: 2 overdue invoices");
  });
  it("a name or number with line breaks can't add lines or headers", () => {
    const m = reminderEmail("Acme\r\nBcc: x@y.z", [{ number: "INV-1\nBcc: a@b.c", amountDue: 1, dueDate: "2026-12-03" }]);
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.body).not.toContain("\nBcc:");
  });
});

describe("sending", () => {
  it("sends one email per contact, grouping their invoices, and logs it", async () => {
    overdue = [inv("a", "INV-1"), inv("a", "INV-2"), inv("b", "INV-3")];
    addresses = new Map([["a", "a@x.nz"], ["b", "b@x.nz"]]);
    const r = await sendInvoiceReminders(tx as never);
    expect(r.status).toBe("done");
    expect(sentMails.map((m) => m.to)).toEqual(["a@x.nz", "b@x.nz"]);
    expect(sentMails[0]!.subject).toBe("Payment reminder: 2 overdue invoices");
    expect(inserted.some((v) => v.direction === "outbound" && v.fromAddress === "owner@example.com")).toBe(true);
    expect(inserted.some((v) => v.action === "create" && v.entityType === "email")).toBe(true);
  });
  it("skips a contact with no address, or reminded in the last 7 days", async () => {
    overdue = [inv("a", "1"), inv("b", "2"), inv("c", "3")];
    addresses = new Map([["b", "b@x.nz"], ["c", "c@x.nz"]]);
    recentTo = new Set(["c@x.nz"]);
    const r = await sendInvoiceReminders(tx as never);
    expect(sentMails.map((m) => m.to)).toEqual(["b@x.nz"]);
    expect(r.result).toContain("2 skipped");
  });
  it("sends to at most 10 people", async () => {
    overdue = Array.from({ length: 14 }, (_, i) => inv(`c${i}`, `N${i}`));
    addresses = new Map(overdue.map((o) => [String(o.contactId), `${o.contactId}@x.nz`]));
    await sendInvoiceReminders(tx as never);
    expect(sentMails).toHaveLength(REMINDER_MAX_PEOPLE);
  });
  it("sends nothing and says so when nothing is overdue, or nobody can be reached", async () => {
    expect((await sendInvoiceReminders(tx as never)).status).toBe("already_done");
    overdue = [inv("a", "1")];
    const r = await sendInvoiceReminders(tx as never);
    expect(r.status).toBe("already_done");
    expect(sentMails).toHaveLength(0);
  });
  it("fails clearly when Xero or the owner's mail isn't connected", async () => {
    overdue = [inv("a", "1")];
    addresses = null;
    expect((await sendInvoiceReminders(tx as never)).status).toBe("failed");
    addresses = new Map([["a", "a@x.nz"]]); gmailOn = false;
    expect((await sendInvoiceReminders(tx as never)).status).toBe("failed");
  });
  it("stops at the first mail error and reports what was sent", async () => {
    overdue = [inv("a", "1"), inv("b", "2"), inv("c", "3")];
    addresses = new Map([["a", "a@x.nz"], ["b", "b@x.nz"], ["c", "c@x.nz"]]);
    gmailThrowsAt = 1;
    const r = await sendInvoiceReminders(tx as never);
    expect(sentMails).toHaveLength(1);
    expect(r.status).toBe("done");
    expect(r.result).toContain("Sent 1");
  });
  it("never puts a client's name or address in what it tells Vigil", async () => {
    overdue = [inv("a", "INV-1")]; addresses = new Map([["a", "a@x.nz"]]);
    const r = await sendInvoiceReminders(tx as never);
    expect(JSON.stringify(r)).not.toMatch(/a@x\.nz|Client a|INV-1/);
  });
});
