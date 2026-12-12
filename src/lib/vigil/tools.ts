import "server-only";
import { sql } from "drizzle-orm";
import { CLOSED_STAGES } from "@/config/pipeline";
import { UPTIME_TARGETS } from "@/config/uptime";
import { nzToday } from "@/lib/date";
import type { Tx } from "@/lib/dal/session";
import { CALL_RESULT_MAX } from "./protocol";
import { probe as realProbe, TRY_TIMEOUT_MS, type Probe } from "./uptime";
import { oneWorkingDayBefore } from "./watches";
import { OPS_TOOLS } from "./tools-ops";
import { DETAIL_TOOLS } from "./tools-detail";

// Investigation tools for Vigil (SOURCE-PROTOCOL.md 6a and 6b, ADR-0016,
// THREAT-MODEL C-113 to C-116). Each helps with findings about named watches
// and answers with short plain text: counts, ages, amounts in NZD and the
// names of stages. NEVER a client, contact or company name, an email address,
// a subject, a task title or a deal's next action: the text goes to an AI
// model and into alert emails. tests/vigil/tools.test.ts fails if a tool's
// query touches a column that holds such text.

export type ToolArgument =
  | { type: "integer" | "number"; min?: number; max?: number }
  | { type: "boolean" }
  | { type: "enum"; values: string[] }
  /** Free-form kinds, used by actions only (ADR-0033). Each is checked in full by `valueFits` below. */
  | { type: "email" }
  | { type: "name" }
  /** New Zealand local time, "YYYY-MM-DDTHH:mm" */
  | { type: "datetime" };

type Common = {
  /** snake_case, unique */
  name: string;
  /** 20 to 300 characters, plain words */
  description: string;
  /** Watches this helps with (1 to 20) */
  watchIds: string[];
  /** Up to 5 named arguments, closed */
  input: Record<string, ToolArgument>;
};

export type ToolEnv = { now: Date; probe: Probe };

export type ToolDef = Common & (
  | { database: true; run: (tx: Tx, env: ToolEnv, input: Record<string, unknown>) => Promise<string> }
  /** Not a database tool: no transaction is open while it runs */
  | { database: false; run: (env: ToolEnv, input: Record<string, unknown>) => Promise<string> }
);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const num = (v: unknown) => Number(v ?? 0);
const nzd = (v: unknown) => `NZ$${Math.round(num(v)).toLocaleString("en-NZ")}`;
const minutesAgo = (now: Date, at: string | null) => (at ? Math.max(0, Math.floor((now.getTime() - new Date(at).getTime()) / 60_000)) : null);
const ago = (m: number | null) => (m === null ? "never" : m < 120 ? `${m} minutes ago` : m < 2 * 1440 ? `${Math.floor(m / 60)} hours ago` : `${Math.floor(m / 1440)} days ago`);

export const TOOLS: readonly ToolDef[] = [
  ...OPS_TOOLS,
  ...DETAIL_TOOLS,
  {
    name: "overdue_invoices_summary",
    description: "Counts unpaid invoices past their due date in bands of how late they are, with the amount owing in each band, and when Xero was last read.",
    watchIds: ["invoices-overdue"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const today = nzToday(env.now);
      const r = (await tx.execute<{ band: string; n: number; owing: string }>(sql`
        select case when ${today}::date - due_date <= 7 then '1 to 7 days' when ${today}::date - due_date <= 30 then '8 to 30 days' else 'over 30 days' end as band,
               count(*)::int as n, coalesce(sum(amount_due), 0) as owing
        from xero_invoices
        where status = 'AUTHORISED' and amount_due > 0 and due_date < ${today}::date
        group by 1`)).rows;
      const synced = (await tx.execute<{ at: string | null }>(sql`select max(last_synced_at)::text as at from xero_invoices`)).rows[0]?.at ?? null;
      const by = new Map(r.map((x) => [x.band, x]));
      const lines = ["1 to 7 days", "8 to 30 days", "over 30 days"].map((b) => {
        const x = by.get(b);
        return `Late ${b}: ${plural(num(x?.n), "invoice")}, ${nzd(x?.owing)} owing.`;
      });
      return [...lines, `Xero was last read ${ago(minutesAgo(env.now, synced))}.`].join("\n");
    },
  },
  {
    name: "overdue_client_tasks_summary",
    description: "Counts overdue client tasks in bands of how late they are, how many nobody is assigned to, how many are high priority, and how many clients are affected.",
    watchIds: ["client-tasks-overdue"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const today = nzToday(env.now);
      const r = (await tx.execute<{ d1: number; d2: number; d3: number; unassigned: number; high: number; clients: number }>(sql`
        select count(*) filter (where ${today}::date - due_date <= 3)::int as d1,
               count(*) filter (where ${today}::date - due_date between 4 and 14)::int as d2,
               count(*) filter (where ${today}::date - due_date > 14)::int as d3,
               count(*) filter (where assigned_to is null)::int as unassigned,
               count(*) filter (where priority::text = 'high')::int as high,
               count(distinct client_id)::int as clients
        from tasks
        where deleted_at is null and client_id is not null and status <> 'done' and due_date < ${today}::date`)).rows[0];
      return [
        `Late 1 to 3 days: ${plural(num(r.d1), "task")}. Late 4 to 14 days: ${plural(num(r.d2), "task")}. Late over 14 days: ${plural(num(r.d3), "task")}.`,
        `${num(r.unassigned)} with nobody assigned, ${num(r.high)} high priority, across ${plural(num(r.clients), "client")}.`,
      ].join("\n");
    },
  },
  {
    name: "quiet_deals_summary",
    description: "Counts open deals past their next-action date by pipeline stage and by how long they have been quiet, with their combined value in NZD.",
    watchIds: ["deals-gone-quiet"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const closed = [...CLOSED_STAGES];
      const rows = (await tx.execute<{ stage: string; n: number; value: string; quiet: number }>(sql`
        select d.stage::text as stage, count(*)::int as n, coalesce(sum(d.value_nzd), 0) as value,
               max(floor(extract(epoch from (${env.now.toISOString()}::timestamptz - greatest(
                 d.created_at,
                 coalesce((select max(a.occurred_at) from activities a where a.deal_id = d.id and a.deleted_at is null), d.created_at),
                 coalesce((select max(e.sent_at) from emails e where e.deal_id = d.id and e.deleted_at is null), d.created_at)
               ))) / 86400))::int as quiet
        from deals d
        where d.deleted_at is null and d.next_action_date < ${nzToday(env.now)}::date
          and d.stage::text not in (${sql.join(closed.map((c) => sql`${c}`), sql`, `)})
        group by d.stage order by n desc`)).rows;
      if (!rows.length) return "No open deals are past their next action date.";
      const total = rows.reduce((s, x) => s + num(x.n), 0);
      const value = rows.reduce((s, x) => s + num(x.value), 0);
      return [
        `${plural(total, "open deal")} past the next action date, worth ${nzd(value)} together.`,
        ...rows.slice(0, 8).map((x) => `${x.stage}: ${plural(num(x.n), "deal")}, ${nzd(x.value)}, the longest quiet ${plural(num(x.quiet), "day")}.`),
      ].join("\n");
    },
  },
  {
    name: "waiting_emails_summary",
    description: "Counts customer emails waiting for a reply by age, how many contacts they come from, and when the last email of each direction arrived (to show whether email sync is alive).",
    watchIds: ["customer-emails-waiting"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const now = env.now.toISOString();
      const cutoff = oneWorkingDayBefore(env.now).toISOString();
      const r = (await tx.execute<{ a: number; b: number; c: number; contacts: number }>(sql`
        select count(*) filter (where e.sent_at > ${now}::timestamptz - interval '3 days')::int as a,
               count(*) filter (where e.sent_at <= ${now}::timestamptz - interval '3 days' and e.sent_at > ${now}::timestamptz - interval '8 days')::int as b,
               count(*) filter (where e.sent_at <= ${now}::timestamptz - interval '8 days')::int as c,
               count(distinct e.contact_id)::int as contacts
        from emails e
        where e.direction = 'inbound' and e.deleted_at is null and e.contact_id is not null
          and e.sent_at <= ${cutoff}::timestamptz and e.sent_at > ${now}::timestamptz - interval '30 days'
          and not exists (
            select 1 from emails r where r.gmail_thread_id = e.gmail_thread_id and r.direction = 'outbound'
              and r.deleted_at is null and r.sent_at > e.sent_at)`)).rows[0];
      const last = (await tx.execute<{ inbound: string | null; outbound: string | null }>(sql`
        select max(sent_at) filter (where direction = 'inbound')::text as inbound, max(sent_at) filter (where direction = 'outbound')::text as outbound
        from emails where deleted_at is null`)).rows[0];
      return [
        `Waiting over a working day: ${plural(num(r.a), "email")} up to 3 days old, ${plural(num(r.b), "email")} 3 to 8 days old, ${plural(num(r.c), "email")} older, from ${plural(num(r.contacts), "contact")}.`,
        `The last email received arrived ${ago(minutesAgo(env.now, last?.inbound ?? null))}; the last one sent went ${ago(minutesAgo(env.now, last?.outbound ?? null))}.`,
      ].join("\n");
    },
  },
  {
    name: "uptime_recheck",
    description: "Opens one of Gray Horizon's own watched addresses once, right now, and says whether it answered, with what kind of status and how quickly.",
    watchIds: UPTIME_TARGETS.map((t) => `uptime-${t.id}`),
    input: { site: { type: "enum", values: UPTIME_TARGETS.map((t) => t.id) } },
    database: false,
    run: async (env, input) => {
      const target = UPTIME_TARGETS.find((t) => t.id === input.site);
      if (!target) return "That address isn't watched.";
      const started = Date.now();
      const status = await env.probe(target.url);
      const ms = Date.now() - started;
      if (status === "error") return `${target.label} did not answer within ${TRY_TIMEOUT_MS / 1000} seconds.`;
      const kind = status < 300 ? "success" : status < 400 ? "redirect" : status < 500 ? "client error" : "server error";
      return `${target.label} answered with status ${status} (${kind}) in ${ms} milliseconds.`;
    },
  },
];

export const defaultEnv = (now: Date): ToolEnv => ({ now, probe: realProbe });

const NAME = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const ARG_NAME = /^[a-z][A-Za-z0-9]*$/;
const WATCH_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;

/** What the protocol's `tools` answer carries: everything but `run`. */
export function published(t: ToolDef) {
  return { name: t.name, description: t.description, watchIds: t.watchIds, input: t.input };
}

/** Everything wrong with one declaration. Empty when it's valid (checked by the test suite). */
export function validateTool(
  t: Pick<ToolDef, "name" | "description" | "watchIds" | "input">, knownWatchIds: ReadonlySet<string>,
  /** For an action (ADR-0033): it may stand apart from any watch, and may take the typed free-form arguments */
  asAction = false,
): string[] {
  const problems: string[] = [];
  if (!NAME.test(t.name) || t.name.length > 60) problems.push(`name "${t.name}" must be snake_case, up to 60 characters`);
  if (t.description.length < 20 || t.description.length > 300 || /[\u0000-\u001f]/.test(t.description)) problems.push("description must be 20 to 300 characters on one line");
  if ((!asAction && !t.watchIds.length) || t.watchIds.length > 20) problems.push(asAction ? "needs 0 to 20 watch ids" : "needs 1 to 20 watch ids");
  for (const id of t.watchIds) {
    if (!WATCH_ID.test(id)) problems.push(`watch id "${id}" isn't kebab-case`);
    else if (!knownWatchIds.has(id)) problems.push(`watch id "${id}" doesn't exist`);
  }
  if (Object.keys(t.input).length > 5) problems.push("at most 5 arguments");
  for (const [n, a] of Object.entries(t.input)) {
    if (!ARG_NAME.test(n) || n.length > 40) problems.push(`argument "${n}" has a bad name`);
    if (/workspace|tenant/i.test(n)) problems.push(`argument "${n}" would let a caller choose a workspace`);
    const kinds = asAction ? ["integer", "number", "boolean", "enum", "email", "name", "datetime"] : ["integer", "number", "boolean", "enum"];
    if (!kinds.includes((a as { type: string }).type)) problems.push(`argument "${n}" must be ${asAction ? "integer, number, boolean, enum, email, name or datetime" : "integer, number, boolean or enum"}`);
    if (a.type === "enum" && (!a.values.length || a.values.length > 20 || a.values.some((v) => !/^[a-z0-9_-]{1,40}$/.test(v)))) problems.push(`argument "${n}" has bad enum values`);
    if ((a.type === "integer" || a.type === "number") && (a.min === undefined || a.max === undefined)) problems.push(`argument "${n}" needs a min and a max`);
  }
  return problems;
}

/** Exactly the published names, each of the right kind and in range. Anything else (an extra field, a missing one) is refused. */
export function argumentsValid(spec: Record<string, ToolArgument>, given: unknown): given is Record<string, unknown> {
  if (typeof given !== "object" || given === null || Array.isArray(given)) return false;
  const entries = Object.entries(given);
  if (entries.length !== Object.keys(spec).length) return false;
  return entries.every(([k, v]) => {
    const a = Object.hasOwn(spec, k) ? spec[k] : undefined;
    if (!a) return false;
    if (a.type === "boolean") return typeof v === "boolean";
    if (a.type === "enum") return typeof v === "string" && a.values.includes(v);
    if (a.type === "email" || a.type === "name" || a.type === "datetime") return false; // actions only: a read-only tool never takes free text
    if (typeof v !== "number" || !Number.isFinite(v) || (a.type === "integer" && !Number.isInteger(v))) return false;
    return (a.min === undefined || v >= a.min) && (a.max === undefined || v <= a.max);
  });
}

/** Plain text: control characters other than a new line become spaces, then it's cut to the protocol's limit. */
export function cleanResult(text: string): string {
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, CALL_RESULT_MAX);
}
