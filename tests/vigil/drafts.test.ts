import { describe, it, expect, beforeEach, vi } from "vitest";

// The draft-replies action (Vigil ADR-0031): drafts only, nothing sent, fixed wording.

type Row = Record<string, unknown>;
let waiting: Row[] = [];
const inserted: Row[] = [];
const made: { threadId: string; to: string; subject: string; bodyText: string }[] = [];
let connected = true;
let failWith: unknown = null;

const tx = {
  execute: async () => ({ rows: waiting }),
  insert: () => ({ values: (v: Row) => { inserted.push(v); return { returning: async () => [{ id: "x" }] }; } }),
};
vi.mock("@/lib/dal/session", () => ({ withAdminScope: async (_w: string, fn: (t: typeof tx) => unknown) => fn(tx) }));
vi.mock("@/lib/google/gmailAdapter", () => ({
  createGmailDraftReply: async (o: { threadId: string; to: string; subject: string; bodyText: string }) => {
    if (!connected) return null;
    if (failWith) throw failWith;
    made.push(o);
    return { draftId: `d${made.length}` };
  },
}));

const { draftRepliesToWaitingEmails, draftReply } = await import("@/lib/vigil/actions-drafts");
const mail = (id: string, over: Row = {}) => ({ id, threadId: `t${id}`, messageId: `m${id}`, from: `${id}@x.nz`, subject: "Quote", firstName: "Sam", ...over });

beforeEach(() => { waiting = []; inserted.length = 0; made.length = 0; connected = true; failWith = null; });

describe("the draft wording", () => {
  it("is fixed, replies in the thread's subject, and can't carry line breaks", () => {
    const d = draftReply("Sam", "Quote");
    expect(d.subject).toBe("Re: Quote");
    expect(d.body).toContain("Hi Sam,");
    expect(draftReply(null, "Re: Quote").subject).toBe("Re: Quote");
    expect(draftReply("Sam\nBcc: a@b.c", "Hi\r\nBcc: a@b.c")).toSatisfy((x: { subject: string; body: string }) => !/[\r\n]/.test(x.subject) && !x.body.includes("\nBcc:"));
  });
});

describe("drafting", () => {
  it("leaves one draft per waiting email, in its thread, and records each", async () => {
    waiting = [mail("a"), mail("b")];
    const r = await draftRepliesToWaitingEmails(tx as never);
    expect(r.status).toBe("done");
    expect(made.map((m) => m.threadId)).toEqual(["ta", "tb"]);
    expect(inserted.filter((v) => v.entityType === "vigil_draft").map((v) => v.entityId)).toEqual(["a", "b"]);
    expect(r.result).toContain("Nothing was sent");
  });
  it("says so when nothing is waiting", async () => {
    expect((await draftRepliesToWaitingEmails(tx as never)).status).toBe("already_done");
  });
  it("skips an email with an unusable sender address", async () => {
    waiting = [mail("a", { from: "not an address" }), mail("b")];
    await draftRepliesToWaitingEmails(tx as never);
    expect(made).toHaveLength(1);
  });
  it("tells the owner to reconnect Google when the permission is missing", async () => {
    waiting = [mail("a")]; failWith = Object.assign(new Error("insufficient"), { code: 403 });
    const r = await draftRepliesToWaitingEmails(tx as never);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("Reconnect Google");
  });
  it("fails clearly when the owner's mail isn't connected", async () => {
    waiting = [mail("a")]; connected = false;
    expect((await draftRepliesToWaitingEmails(tx as never)).status).toBe("failed");
  });
  it("never puts a sender or subject in what it tells Vigil", async () => {
    waiting = [mail("a", { subject: "Secret quote" })];
    const r = await draftRepliesToWaitingEmails(tx as never);
    expect(JSON.stringify(r)).not.toMatch(/a@x\.nz|Secret|Sam/);
  });
});
