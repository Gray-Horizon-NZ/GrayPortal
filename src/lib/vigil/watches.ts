import "server-only";
import { sql } from "drizzle-orm";
import { CLOSED_STAGES } from "@/config/pipeline";
import { nzToday } from "@/lib/date";
import type { Tx } from "@/lib/dal/session";
import { uptimeWatches } from "./uptime";
import { OPS_WATCHES } from "./watches-ops";

// What GrayPortal can tell Vigil (SOURCE-PROTOCOL.md sections 5 and 6). A watch
// measures one thing and answers one number and one plain line. Vigil decides
// what is worth a finding. Lines carry counts, amounts and ages only: never a
// client's name, an email address or a subject, because the line goes to an AI
// model and into alert emails.

export type WatchDef = {
  id: string;
  label: string;
  severity: "urgent" | "attention";
  help: string;
  unit: string;
  defaultRule: { above?: number; below?: number };
  /** Null when it can run; otherwise why not (the protocol's unavailableReason). */
  availability?: (tx: Tx) => Promise<"not_connected" | null>;
  check: (tx: Tx, now: Date) => Promise<{ value: number; detail: string } | null>;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const num = (v: unknown) => Number(v ?? 0);

/** The instant one working day (Monday to Friday, NZ time) before `at`. */
export function oneWorkingDayBefore(at: Date): Date {
  const d = new Date(at.getTime());
  let left = 1;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() - 1);
    const day = new Date(d.toLocaleString("en-US", { timeZone: "Pacific/Auckland" })).getDay();
    if (day !== 0 && day !== 6) left--;
  }
  return d;
}

export const WATCHES: readonly WatchDef[] = [
  ...uptimeWatches(),
  ...OPS_WATCHES,
  {
    id: "invoices-overdue",
    label: "Invoices are overdue",
    severity: "attention",
    help: "Checks Xero for sent invoices past their due date and still unpaid. The number is how many days late the oldest one is.",
    unit: "days",
    defaultRule: { above: 7 },
    availability: async (tx) => {
      const r = await tx.execute<{ n: number }>(sql`select count(*)::int as n from xero_connections where deleted_at is null`);
      return num(r.rows[0]?.n) > 0 ? null : "not_connected";
    },
    check: async (tx, now) => {
      const r = await tx.execute<{ n: number; owing: string; oldest: number }>(sql`
        select count(*)::int as n, coalesce(sum(amount_due), 0) as owing,
               coalesce(max(${nzToday(now)}::date - due_date), 0)::int as oldest
        from xero_invoices
        where status = 'AUTHORISED' and amount_due > 0 and due_date < ${nzToday(now)}::date`);
      const { n, owing, oldest } = r.rows[0];
      if (!num(n)) return { value: 0, detail: "No overdue invoices" };
      return { value: num(oldest), detail: `${plural(num(n), "invoice")} overdue, NZ$${Math.round(num(owing)).toLocaleString("en-NZ")} owing, the oldest ${plural(num(oldest), "day")} late` };
    },
  },
  {
    id: "client-tasks-overdue",
    label: "Client tasks are overdue",
    severity: "attention",
    help: "Checks client tasks that are past their due date and not done. The number is how many days late the longest-overdue one is.",
    unit: "days",
    defaultRule: { above: 2 },
    check: async (tx, now) => {
      const r = await tx.execute<{ n: number; oldest: number }>(sql`
        select count(*)::int as n, coalesce(max(${nzToday(now)}::date - due_date), 0)::int as oldest
        from tasks
        where deleted_at is null and client_id is not null and status <> 'done' and due_date < ${nzToday(now)}::date`);
      const { n, oldest } = r.rows[0];
      if (!num(n)) return { value: 0, detail: "No overdue client tasks" };
      return { value: num(oldest), detail: `${plural(num(n), "client task")} overdue, the longest ${plural(num(oldest), "day")} late` };
    },
  },
  {
    id: "own-tasks-due",
    label: "Your own tasks are due",
    severity: "attention",
    help: "Checks Gray Horizon's own task lists (not client tasks) for tasks due today or already past due and not done. The number is how many there are. A task's due date has no time of day, so this cannot say when today.",
    unit: "tasks",
    defaultRule: { above: 0 },
    check: async (tx, now) => {
      const r = await tx.execute<{ n: number; today: number; late: number; oldest: number; high: number }>(sql`
        select count(*)::int as n,
               count(*) filter (where due_date = ${nzToday(now)}::date)::int as today,
               count(*) filter (where due_date < ${nzToday(now)}::date)::int as late,
               coalesce(max(${nzToday(now)}::date - due_date), 0)::int as oldest,
               count(*) filter (where priority = 'high')::int as high
        from tasks
        where deleted_at is null and client_id is null and internal_list is not null
          and status <> 'done' and due_date <= ${nzToday(now)}::date`);
      const { n, today, late, oldest, high } = r.rows[0];
      if (!num(n)) return { value: 0, detail: "None of your own tasks are due or overdue" };
      const parts = [`${num(today)} due today`, `${num(late)} overdue${num(late) ? `, the oldest ${plural(num(oldest), "day")} late` : ""}`];
      if (num(high)) parts.push(`${num(high)} high priority`);
      return { value: num(n), detail: `${plural(num(n), "of your own task")} due or overdue: ${parts.join(", ")}` };
    },
  },
  {
    id: "deals-gone-quiet",
    label: "A deal has gone quiet",
    severity: "attention",
    help: "Checks open deals past their next-action date with no calls, meetings, notes or emails since. The number is the longest quiet spell in days.",
    unit: "days",
    defaultRule: { above: 14 },
    check: async (tx, now) => {
      const closed = [...CLOSED_STAGES];
      const r = await tx.execute<{ n: number; quiet: number }>(sql`
        with quiet as (
          select floor(extract(epoch from (${now.toISOString()}::timestamptz - greatest(
            d.created_at,
            coalesce((select max(a.occurred_at) from activities a where a.deal_id = d.id and a.deleted_at is null), d.created_at),
            coalesce((select max(e.sent_at) from emails e where e.deal_id = d.id and e.deleted_at is null), d.created_at)
          ))) / 86400)::int as days
          from deals d
          where d.deleted_at is null and d.next_action_date < ${nzToday(now)}::date
            and d.stage::text not in (${sql.join(closed.map((c) => sql`${c}`), sql`, `)}))
        select count(*)::int as n, coalesce(max(days), 0)::int as quiet from quiet`);
      const { n, quiet } = r.rows[0];
      if (!num(n)) return { value: 0, detail: "No open deals past their next action" };
      return { value: num(quiet), detail: `${plural(num(n), "open deal")} past the next action date, the quietest with no activity for ${plural(num(quiet), "day")}` };
    },
  },
  {
    id: "customer-emails-waiting",
    label: "Customer emails are waiting for a reply",
    severity: "attention",
    help: "Checks emails from known contacts that have had no reply in the same thread for over a working day. The number is how many are waiting.",
    unit: "emails",
    defaultRule: { above: 0 },
    check: async (tx, now) => {
      const cutoff = oneWorkingDayBefore(now).toISOString();
      const r = await tx.execute<{ n: number; oldest: number }>(sql`
        select count(*)::int as n,
               coalesce(max(floor(extract(epoch from (${now.toISOString()}::timestamptz - e.sent_at)) / 86400)), 0)::int as oldest
        from emails e
        where e.direction = 'inbound' and e.deleted_at is null and e.contact_id is not null
          and e.sent_at <= ${cutoff}::timestamptz and e.sent_at > ${now.toISOString()}::timestamptz - interval '30 days'
          and not exists (
            select 1 from emails r where r.gmail_thread_id = e.gmail_thread_id and r.direction = 'outbound'
              and r.deleted_at is null and r.sent_at > e.sent_at)`);
      const { n, oldest } = r.rows[0];
      if (!num(n)) return { value: 0, detail: "No customer emails waiting" };
      return { value: num(n), detail: `${plural(num(n), "customer email")} waiting over a working day for a reply, the oldest ${plural(num(oldest), "day")}` };
    },
  },
];
