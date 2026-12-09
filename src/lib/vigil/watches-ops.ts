import "server-only";
import { sql } from "drizzle-orm";
import { nzToday } from "@/lib/date";
import type { WatchDef } from "./watches";

// What Vigil watches in how Gray Horizon runs: the seven background jobs (are
// they still running?), the sales pipeline, renewals, ad spend, client health,
// security. A reading is a number and one plain line of counts, ages and NZD
// amounts. NEVER a client, contact or company name, an email address, a
// subject, a task title or a credential's label.

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const num = (v: unknown) => Number(v ?? 0);
const hoursText = (h: number) => (h < 48 ? plural(h, "hour") : plural(Math.floor(h / 24), "day"));

/** Hours since a timestamp, from the same `now` Vigil's request used. */
const hoursSince = (now: Date, col: string) => sql.raw(`floor(extract(epoch from ('${now.toISOString()}'::timestamptz - ${col})) / 3600)::int`);

export const OPS_WATCHES: readonly WatchDef[] = [
  // ── Background jobs: each one quietly stopping is the failure nobody sees ──
  {
    id: "health-scores-stale",
    label: "Client health scores have stopped updating",
    severity: "attention",
    help: "Hours since client health scores were last worked out. A long gap means the nightly health job has stopped and every score on the dashboard is out of date.",
    unit: "hours",
    defaultRule: { above: 36 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ h: number | null }>(sql`select ${hoursSince(now, "max(computed_at)")} as h from client_health_scores`)).rows[0];
      if (r.h === null) return null;
      return { value: num(r.h), detail: `Health scores were last worked out ${hoursText(num(r.h))} ago` };
    },
  },
  {
    id: "xero-sync-stale",
    label: "Xero invoices have stopped syncing",
    severity: "attention",
    help: "Hours since invoices were last read from Xero. While this is stale, the overdue-invoice watch is looking at old numbers.",
    unit: "hours",
    defaultRule: { above: 48 },
    availability: async (tx) => {
      const r = await tx.execute<{ n: number }>(sql`select count(*)::int as n from xero_connections where deleted_at is null`);
      return num(r.rows[0]?.n) > 0 ? null : "not_connected";
    },
    check: async (tx, now) => {
      const r = (await tx.execute<{ h: number | null }>(sql`select ${hoursSince(now, "max(last_synced_at)")} as h from xero_invoices`)).rows[0];
      if (r.h === null) return null;
      return { value: num(r.h), detail: `Xero was last read ${hoursText(num(r.h))} ago` };
    },
  },
  {
    id: "gmail-sync-stale",
    label: "Customer email has stopped arriving",
    severity: "attention",
    help: "Hours since the last email came in through Gmail, checked only when mail normally arrives most days. A long silence can mean the Gmail connection has broken.",
    unit: "hours",
    defaultRule: { above: 72 },
    check: async (tx, now) => {
      const at = now.toISOString();
      const r = (await tx.execute<{ earlier: number; h: number | null }>(sql`
        select count(*) filter (where sent_at >= ${at}::timestamptz - interval '33 days' and sent_at < ${at}::timestamptz - interval '3 days')::int as earlier,
               ${hoursSince(now, "max(sent_at)")} as h
        from emails where direction = 'inbound' and deleted_at is null and sent_at <= ${at}::timestamptz`)).rows[0];
      if (num(r.earlier) < 12 || r.h === null) return null;
      return { value: num(r.h), detail: `The last email arrived ${hoursText(num(r.h))} ago, on a mailbox that normally gets several a week` };
    },
  },
  {
    id: "recurring-tasks-late",
    label: "Recurring tasks have not been created",
    severity: "attention",
    help: "Recurring tasks whose due date has passed without the next one being made. The number is how many days late the oldest is. It means the recurring job has stopped.",
    unit: "days",
    defaultRule: { above: 1 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ n: number; oldest: number }>(sql`
        select count(*)::int as n, coalesce(max(${nzToday(now)}::date - next_due_date), 0)::int as oldest
        from recurring_templates where deleted_at is null and next_due_date < ${nzToday(now)}::date`)).rows[0];
      if (!num(r.n)) return { value: 0, detail: "Every recurring task is up to date" };
      return { value: num(r.oldest), detail: `${plural(num(r.n), "recurring task")} not created on time, the oldest ${plural(num(r.oldest), "day")} late` };
    },
  },
  {
    id: "campaign-not-sent",
    label: "A scheduled client email did not go out",
    severity: "attention",
    help: "Client email campaigns still marked scheduled more than 30 minutes after their send time. The campaign job should have sent them.",
    unit: "campaigns",
    defaultRule: { above: 0 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from email_campaigns
        where deleted_at is null and status = 'scheduled' and scheduled_for < ${now.toISOString()}::timestamptz - interval '30 minutes'`)).rows[0];
      return { value: num(r.n), detail: num(r.n) ? `${plural(num(r.n), "scheduled campaign")} more than 30 minutes past ${num(r.n) === 1 ? "its" : "their"} send time` : "Nothing is overdue to send" };
    },
  },
  {
    id: "campaign-sends-failing",
    label: "Client emails are failing to send",
    severity: "attention",
    help: "Campaign emails that failed to send in the last 24 hours. A few can be bad addresses; many mean the Gmail connection is refusing.",
    unit: "emails",
    defaultRule: { above: 2 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ failed: number; total: number }>(sql`
        select count(*) filter (where status = 'failed')::int as failed, count(*) filter (where status in ('sent', 'failed'))::int as total
        from campaign_recipients where created_at >= ${now.toISOString()}::timestamptz - interval '24 hours'`)).rows[0];
      if (!num(r.total)) return null;
      return { value: num(r.failed), detail: `${num(r.failed)} of ${num(r.total)} campaign emails failed in the last 24 hours` };
    },
  },
  // ── Pipeline, renewals, money ──
  {
    id: "lead-unanswered",
    label: "A new lead has not had a reply",
    severity: "attention",
    help: "Hours the longest-waiting new lead has gone without a first response. Ad leads go cold fast, so speed here is worth money.",
    unit: "hours",
    defaultRule: { above: 12 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ n: number; h: number | null }>(sql`
        select count(*)::int as n, ${hoursSince(now, "min(received_at)")} as h
        from incrementum_leads
        where deleted_at is null and stage = 'new' and first_response_at is null and received_at <= ${now.toISOString()}::timestamptz`)).rows[0];
      if (!num(r.n) || r.h === null) return { value: 0, detail: "Every new lead has had a response" };
      return { value: num(r.h), detail: `${plural(num(r.n), "new lead")} without a reply, the longest waiting ${hoursText(num(r.h))}` };
    },
  },
  {
    id: "access-requests-waiting",
    label: "Portal access requests are waiting for approval",
    severity: "attention",
    help: "Client requests for portal access that nobody has approved or denied after a day. The number is how many days the oldest has waited.",
    unit: "days",
    defaultRule: { above: 1 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ n: number; d: number | null }>(sql`
        select count(*)::int as n, floor(extract(epoch from (${now.toISOString()}::timestamptz - min(requested_at))) / 86400)::int as d
        from portal_access_requests where status = 'pending'`)).rows[0];
      if (!num(r.n) || r.d === null) return { value: 0, detail: "No access requests are waiting" };
      return { value: num(r.d), detail: `${plural(num(r.n), "access request")} waiting, the oldest for ${plural(num(r.d), "day")}` };
    },
  },
  {
    id: "engagement-term-ending",
    label: "A client's minimum term is ending",
    severity: "attention",
    help: "Days until the soonest minimum term ends among active engagements. Below 30 days is the window to talk about renewal. Negative means a term already ended.",
    unit: "days",
    defaultRule: { below: 30 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ n: number; d: number | null }>(sql`
        select count(*)::int as n, min(min_term_end - ${nzToday(now)}::date)::int as d
        from incrementum_engagements where deleted_at is null and status = 'active' and min_term_end is not null`)).rows[0];
      if (!num(r.n) || r.d === null) return null;
      return { value: num(r.d), detail: `The soonest of ${plural(num(r.n), "active term")} ends in ${plural(num(r.d), "day")}` };
    },
  },
  {
    id: "ads-budget-month-used",
    label: "The ad budget for the month is nearly used",
    severity: "attention",
    help: "Percent of this month's ad budget already spent, from the spend recorded in Terminal. Above 90 means the month's budget is nearly gone.",
    unit: "%",
    defaultRule: { above: 90 },
    check: async (tx, now) => {
      const today = nzToday(now);
      const r = (await tx.execute<{ monthly: string | null; spent: string }>(sql`
        select (select monthly_nzd from ads_budget where id = 1) as monthly,
               coalesce((select sum(amount_nzd) from ads_spend where deleted_at is null
                         and spent_on >= date_trunc('month', ${today}::date)::date and spent_on <= ${today}::date), 0) as spent`)).rows[0];
      const monthly = num(r.monthly);
      if (!monthly) return null;
      const pct = Math.round((num(r.spent) / monthly) * 100);
      return { value: pct, detail: `NZ$${Math.round(num(r.spent)).toLocaleString("en-NZ")} of the NZ$${Math.round(monthly).toLocaleString("en-NZ")} monthly ad budget spent (${pct}%)` };
    },
  },
  {
    id: "client-health-low",
    label: "A client's health score is low",
    severity: "attention",
    help: "The lowest current client health score out of 100, from payments, tasks, activity and deal momentum. Below 40 means that client needs attention soon.",
    unit: "score",
    defaultRule: { below: 40 },
    check: async (tx) => {
      const r = (await tx.execute<{ n: number; low: number | null; clients: number }>(sql`
        with latest as (
          select distinct on (h.client_id) h.client_id, h.score from client_health_scores h
          join clients c on c.id = h.client_id and c.deleted_at is null
          order by h.client_id, h.computed_at desc)
        select count(*) filter (where score < 40)::int as n, min(score)::float as low, count(*)::int as clients from latest`)).rows[0];
      if (r.low === null) return null;
      const low = Math.round(num(r.low));
      return { value: low, detail: `The lowest of ${plural(num(r.clients), "client score")} is ${low}; ${num(r.n)} below 40` };
    },
  },
  // ── Security ──
  {
    id: "login-failures-spike",
    label: "Many failed sign-ins in the last hour",
    severity: "urgent",
    help: "Failed sign-in attempts to GrayPortal in the last hour. A burst of them can be someone guessing passwords.",
    unit: "attempts",
    defaultRule: { above: 10 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ n: number; ips: number }>(sql`
        select count(*)::int as n, count(distinct ip_address)::int as ips from login_events
        where success = false and occurred_at >= ${now.toISOString()}::timestamptz - interval '1 hour'`)).rows[0];
      return { value: num(r.n), detail: `${plural(num(r.n), "failed sign-in")} in the last hour from ${plural(num(r.ips), "address", "addresses")}` };
    },
  },
  {
    id: "credentials-not-rotated",
    label: "Stored client logins have not been changed in a year",
    severity: "attention",
    help: "Logins kept in the vault that have not been rotated for over a year, or never. Old shared passwords are a risk if a contractor or tool is compromised.",
    unit: "logins",
    defaultRule: { above: 0 },
    check: async (tx, now) => {
      const r = (await tx.execute<{ old: number; total: number }>(sql`
        select count(*) filter (where coalesce(last_rotated_at, created_at) < ${now.toISOString()}::timestamptz - interval '365 days')::int as old, count(*)::int as total
        from credentials where deleted_at is null`)).rows[0];
      if (!num(r.total)) return null;
      return { value: num(r.old), detail: `${num(r.old)} of ${plural(num(r.total), "stored login")} not changed in over a year` };
    },
  },
];
