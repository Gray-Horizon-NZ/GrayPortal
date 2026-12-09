import { describe, it, expect, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

vi.mock("server-only", () => ({}));
const { WATCHES } = await import("@/lib/vigil/watches");
const { OPS_WATCHES } = await import("@/lib/vigil/watches-ops");
const { TOOLS } = await import("@/lib/vigil/tools");
const { OPS_TOOLS } = await import("@/lib/vigil/tools-ops");

// The operations watches and tools (watches-ops.ts, tools-ops.ts): the contract
// every watch keeps, and that each tool explains a watch that exists.

const NOW = new Date("2026-12-09T05:00:00Z");
const dialect = new PgDialect();

describe("operations watches", () => {
  it("have unique kebab-case ids across every GrayPortal watch", () => {
    const ids = WATCHES.map((w) => w.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/);
  });
  it("each has a plain label, help, unit and a finite rule", () => {
    for (const w of OPS_WATCHES) {
      expect(w.label, w.id).not.toMatch(/[.!]$/);
      expect(w.label.length, w.id).toBeLessThanOrEqual(70);
      expect(w.help.length, w.id).toBeGreaterThanOrEqual(20);
      expect(w.help.length, w.id).toBeLessThanOrEqual(300);
      expect(w.unit.trim(), w.id).not.toBe("");
      const limits = [w.defaultRule.above, w.defaultRule.below].filter((n): n is number => n !== undefined);
      expect(limits.length, w.id).toBeGreaterThan(0);
      for (const n of limits) expect(Number.isFinite(n)).toBe(true);
    }
  });
  it("only login failures are urgent: the rest open a finding without an alert email", () => {
    expect(OPS_WATCHES.filter((w) => w.severity === "urgent").map((w) => w.id)).toEqual(["login-failures-spike"]);
  });
  it("the Xero sync watch waits for Xero like the invoice watch", async () => {
    const w = OPS_WATCHES.find((x) => x.id === "xero-sync-stale")!;
    const tx = { execute: async () => ({ rows: [{ n: 0 }] }) };
    expect(await w.availability!(tx as never)).toBe("not_connected");
  });
  it("a reading never carries the words a client would recognise (canned rows, no names exist in any query)", async () => {
    for (const w of OPS_WATCHES) {
      const seen: string[] = [];
      const tx = { execute: async (q: Parameters<typeof dialect.sqlToQuery>[0]) => { seen.push(dialect.sqlToQuery(q).sql); return { rows: [{ n: 2, h: 5, d: 3, low: 12, clients: 4, earlier: 20, oldest: 4, ips: 2, old: 1, total: 3, failed: 1, monthly: "400", spent: "380" }] }; } };
      const r = await w.check(tx as never, NOW);
      if (r) expect(r.detail, w.id).not.toMatch(/@|https?:/);
      expect(seen.join(" "), w.id).not.toMatch(/\b(contact_name|first_name|last_name|subject|snippet|title|label|username|encrypted_secret|notes?)\b/i);
    }
  });
});

describe("operations tools", () => {
  it("are all part of the published list, and each explains watches that exist", () => {
    const watchIds = new Set(WATCHES.map((w) => w.id));
    for (const t of OPS_TOOLS) {
      expect(TOOLS).toContain(t);
      for (const id of t.watchIds) expect(watchIds.has(id), `${t.name} names unknown watch ${id}`).toBe(true);
    }
  });
  it("every operations watch has at least one tool that explains it", () => {
    const covered = new Set(TOOLS.flatMap((t) => t.watchIds));
    const bare = OPS_WATCHES.filter((w) => !covered.has(w.id)).map((w) => w.id);
    expect(bare).toEqual([]);
  });
});
