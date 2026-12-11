import { describe, it, expect, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

vi.mock("server-only", () => ({}));
const { WATCHES } = await import("@/lib/vigil/watches");
const { TOOLS } = await import("@/lib/vigil/tools");
const { DETAIL_TOOLS, DETAIL_TOOL_NAMES } = await import("@/lib/vigil/tools-detail");

// Gray Horizon's own task lists, for Vigil to text about (not client tasks).
// REQ OWN-1: a watch counts own tasks due today or overdue. OWN-2: its line carries counts only.
// OWN-3: a detail tool names them, and only at Vigil's full data level (it is a detail tool).
// OWN-4: client tasks never count as own tasks.

const NOW = new Date("2026-12-12T20:00:00Z"); // 13 Dec, NZ
const dialect = new PgDialect();
const watch = WATCHES.find((w) => w.id === "own-tasks-due")!;
const tool = DETAIL_TOOLS.find((t) => t.name === "own_task_titles")!;

function fake(rows: Record<string, unknown>[]) {
  const seen: string[] = [];
  const tx = { execute: async (q: Parameters<typeof dialect.sqlToQuery>[0]) => { seen.push(dialect.sqlToQuery(q).sql); return { rows }; } };
  return { tx, seen };
}

describe("own-tasks-due watch", () => {
  it("OWN-1: exists, is a kebab-case attention watch that fires on any task", () => {
    expect(watch).toBeDefined();
    expect(watch.severity).toBe("attention");
    expect(watch.defaultRule).toEqual({ above: 0 });
    expect(watch.unit).toBe("tasks");
  });

  it("OWN-1: reports the count and splits today from overdue", async () => {
    const { tx } = fake([{ n: 4, today: 1, late: 3, oldest: 5, high: 2 }]);
    const r = await watch.check(tx as never, NOW);
    expect(r!.value).toBe(4);
    expect(r!.detail).toBe("4 of your own tasks due or overdue: 1 due today, 3 overdue, the oldest 5 days late, 2 high priority");
  });

  it("OWN-1: reads zero, not an error, when nothing is due", async () => {
    const { tx } = fake([{ n: 0, today: 0, late: 0, oldest: 0, high: 0 }]);
    expect(await watch.check(tx as never, NOW)).toEqual({ value: 0, detail: "None of your own tasks are due or overdue" });
  });

  it("OWN-4: only internal tasks, never client tasks, done tasks or deleted ones", async () => {
    const { tx, seen } = fake([{ n: 0, today: 0, late: 0, oldest: 0, high: 0 }]);
    await watch.check(tx as never, NOW);
    const q = seen.join(" ");
    expect(q).toMatch(/client_id is null/);
    expect(q).toMatch(/internal_list is not null/);
    expect(q).toMatch(/status <> 'done'/);
    expect(q).toMatch(/deleted_at is null/);
  });

  it("OWN-2: the watch reads no words, and its line has none", async () => {
    const { tx, seen } = fake([{ n: 2, today: 1, late: 1, oldest: 1, high: 0 }]);
    const r = await watch.check(tx as never, NOW);
    expect(seen.join(" ")).not.toMatch(/\b(title|notes?|description|name|email)\b/i);
    expect(r!.detail).not.toMatch(/"|@|https?:/);
  });
});

describe("own_task_titles tool", () => {
  const env = { now: NOW } as never;

  it("OWN-3: is published, is a detail tool, and explains a watch that exists", () => {
    expect(TOOLS).toContain(tool);
    expect(DETAIL_TOOL_NAMES).toContain("own_task_titles");
    expect(tool.watchIds).toEqual(["own-tasks-due"]);
  });

  it("OWN-3: names the tasks, high priority first, and says due today versus late", async () => {
    const { tx } = fake([
      { title: "Send Apex invoice", priority: "high", late: 2 },
      { title: "Renew domain", priority: "normal", late: 0 },
    ]);
    const out = await tool.run(tx as never, env, { limit: 5 });
    expect(out).toContain('"Send Apex invoice": high priority, 2 days late.');
    expect(out).toContain('"Renew domain": normal priority, due today.');
  });

  it("OWN-3: says so when nothing is due", async () => {
    const { tx } = fake([]);
    expect(await tool.run(tx as never, env, { limit: 5 })).toBe("None of your own tasks are due or overdue.");
  });

  it("OWN-3: puts high priority first, then the oldest, and keeps to internal tasks", async () => {
    const { tx, seen } = fake([]);
    await tool.run(tx as never, env, { limit: 3 });
    const q = seen.join(" ");
    expect(q).toMatch(/order by \(t\.priority = 'high'\) desc, t\.due_date asc/);
    expect(q).toMatch(/client_id is null/);
    expect(q).toMatch(/internal_list is not null/);
    expect(q).not.toMatch(/\b(email|phone|notes?|body|description)\b/i);
  });

  it("OWN-3: a title is flattened to one line", async () => {
    const { tx } = fake([{ title: "Line one\nline two\u0000", priority: "normal", late: 1 }]);
    const out = String(await tool.run(tx as never, env, { limit: 1 }));
    expect(out.split("\n")).toHaveLength(2);
  });
});
