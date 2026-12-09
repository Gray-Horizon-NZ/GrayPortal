import "server-only";
import { sql } from "drizzle-orm";
import { nzToday } from "@/lib/date";
import type { ToolDef } from "./tools";

// Investigation tools for the operations watches (watches-ops.ts). Same rules
// as tools.ts: read-only, plain text of counts, ages, bands, scores and NZD
// amounts. Clients, leads, campaigns and engagements are numbered, never
// named. A failure's text is sorted into a fixed group, never quoted.

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const num = (v: unknown) => Number(v ?? 0);
const nzd = (v: unknown) => `NZ$${Math.round(num(v)).toLocaleString("en-NZ")}`;
const ago = (hours: number | null) => (hours === null ? "never" : hours < 48 ? `${hours} hours ago` : `${Math.floor(hours / 24)} days ago`);
const hrs = (now: Date, col: string) => sql.raw(`floor(extract(epoch from ('${now.toISOString()}'::timestamptz - ${col})) / 3600)::int`);
const int = (min: number, max: number) => ({ type: "integer" as const, min, max });

export const OPS_TOOLS: readonly ToolDef[] = [
  {
    name: "background_job_freshness",
    description: "Shows when each background job last did its work: health scores worked out, Xero read, Gmail mail received, recurring tasks made, and campaigns sent, with the counts behind each.",
    watchIds: ["health-scores-stale", "xero-sync-stale", "gmail-sync-stale", "recurring-tasks-late", "campaign-not-sent"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const now = env.now;
      const q = async <T extends Record<string, unknown>>(s: ReturnType<typeof sql>) => ((await tx.execute<T>(s)).rows[0] ?? {}) as T;
      const h = await q<{ h: number | null; n: number }>(sql`select ${hrs(now, "max(computed_at)")} as h, count(*)::int as n from client_health_scores`);
      const x = await q<{ h: number | null; n: number }>(sql`select ${hrs(now, "max(last_synced_at)")} as h, count(*)::int as n from xero_invoices`);
      const g = await q<{ h: number | null; d7: number }>(sql`
        select ${hrs(now, "max(sent_at)")} as h, count(*) filter (where sent_at >= ${now.toISOString()}::timestamptz - interval '7 days')::int as d7
        from emails where direction = 'inbound' and deleted_at is null and sent_at <= ${now.toISOString()}::timestamptz`);
      const r = await q<{ n: number; late: number; oldest: number }>(sql`
        select count(*)::int as n, count(*) filter (where next_due_date < ${nzToday(now)}::date)::int as late,
               coalesce(max(${nzToday(now)}::date - next_due_date) filter (where next_due_date < ${nzToday(now)}::date), 0)::int as oldest
        from recurring_templates where deleted_at is null`);
      const c = await q<{ scheduled: number; late: number; h: number | null }>(sql`
        select count(*) filter (where status = 'scheduled')::int as scheduled,
               count(*) filter (where status = 'scheduled' and scheduled_for < ${now.toISOString()}::timestamptz - interval '30 minutes')::int as late,
               ${hrs(now, "max(sent_at)")} as h
        from email_campaigns where deleted_at is null`);
      return [
        `Health scores: last worked out ${ago(h.h)}, ${plural(num(h.n), "score row")} stored.`,
        `Xero: invoices last read ${ago(x.h)}, ${plural(num(x.n), "invoice")} stored.`,
        `Gmail: last inbound email ${ago(g.h)}, ${plural(num(g.d7), "email")} in the last 7 days.`,
        `Recurring tasks: ${plural(num(r.n), "template")}, ${num(r.late)} late${num(r.late) ? `, the oldest ${plural(num(r.oldest), "day")}` : ""}.`,
        `Campaigns: ${num(c.scheduled)} scheduled (${num(c.late)} past their send time), last one sent ${ago(c.h)}.`,
      ].join("\n");
    },
  },
  {
    name: "client_health_breakdown",
    description: "Lists the lowest client health scores with the trend and the four parts of each score (payments, tasks, activity, deal momentum). Clients are numbered, not named.",
    watchIds: ["client-health-low", "health-scores-stale"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, _env, input) => {
      const rows = (await tx.execute<{ score: number; trend: string; p: number; t: number; a: number; d: number; at: string }>(sql`
        with latest as (
          select distinct on (h.client_id) h.* from client_health_scores h
          join clients c on c.id = h.client_id and c.deleted_at is null
          order by h.client_id, h.computed_at desc)
        select score::float as score, trend, payment_component::float as p, task_component::float as t, activity_component::float as a,
               deal_momentum_component::float as d, computed_at::text as at
        from latest order by score asc limit ${Number(input.limit)}`)).rows;
      if (!rows.length) return "No health scores have been worked out yet.";
      return rows.map((r, i) => `Client ${i + 1}: score ${Math.round(num(r.score))}, trend ${r.trend}; payments ${Math.round(num(r.p))}, tasks ${Math.round(num(r.t))}, activity ${Math.round(num(r.a))}, deals ${Math.round(num(r.d))}.`).join("\n");
    },
  },
  {
    name: "lead_response_times",
    description: "Counts new leads by how long they have waited without a reply, how many leads arrived and were answered in the last few days, and the typical hours to a first reply.",
    watchIds: ["lead-unanswered"],
    input: { days: int(1, 30) },
    database: true,
    run: async (tx, env, input) => {
      const at = env.now.toISOString();
      const bands = (await tx.execute<{ band: string; n: number }>(sql`
        select case when received_at > ${at}::timestamptz - interval '4 hours' then 'under 4 hours'
                    when received_at > ${at}::timestamptz - interval '12 hours' then '4 to 12 hours'
                    when received_at > ${at}::timestamptz - interval '24 hours' then '12 to 24 hours' else 'over 24 hours' end as band, count(*)::int as n
        from incrementum_leads where deleted_at is null and stage = 'new' and first_response_at is null and received_at <= ${at}::timestamptz group by 1`)).rows;
      const s = (await tx.execute<{ got: number; answered: number; median: number | null }>(sql`
        select count(*)::int as got, count(first_response_at)::int as answered,
               round((percentile_cont(0.5) within group (order by extract(epoch from (first_response_at - received_at)) / 3600))::numeric, 1)::float as median
        from incrementum_leads where deleted_at is null and received_at >= ${at}::timestamptz - make_interval(days => ${Number(input.days)})`)).rows[0];
      const by = new Map(bands.map((b) => [b.band, b.n]));
      const waiting = ["under 4 hours", "4 to 12 hours", "12 to 24 hours", "over 24 hours"].map((b) => `${b}: ${num(by.get(b))}`).join(", ");
      return [`Waiting for a first reply: ${waiting}.`,
        `Last ${plural(Number(input.days), "day")}: ${num(s.got)} leads arrived, ${num(s.answered)} answered${s.median === null ? "" : `, typical time to first reply ${s.median} hours`}.`].join("\n");
    },
  },
  {
    name: "campaign_delivery_state",
    description: "For the most recent client email campaigns: status, how far past its send time, and recipients queued, sent, failed or skipped, with failures grouped into fixed reasons. Campaigns are numbered, not named.",
    watchIds: ["campaign-not-sent", "campaign-sends-failing"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const at = env.now.toISOString();
      const cs = (await tx.execute<{ id: string; status: string; late: number | null }>(sql`
        select id, status, floor(extract(epoch from (${at}::timestamptz - scheduled_for)) / 60)::int as late
        from email_campaigns where deleted_at is null order by coalesce(sent_at, scheduled_for, created_at) desc limit 5`)).rows;
      if (!cs.length) return "No client email campaigns exist.";
      const lines: string[] = [];
      for (const [i, c] of cs.entries()) {
        const rec = (await tx.execute<{ status: string; n: number }>(sql`select status, count(*)::int as n from campaign_recipients where campaign_id = ${c.id}::uuid group by status order by status`)).rows;
        const why = (await tx.execute<{ reason: string; n: number }>(sql`
          select case when lower(coalesce(error, '')) ~ 'invalid|address|recipient|mailbox|no such' then 'bad address'
                      when lower(coalesce(error, '')) ~ 'auth|token|credential|forbidden|401|403|scope' then 'sign-in problem'
                      when lower(coalesce(error, '')) ~ 'rate|quota|limit|429' then 'rate or quota limit'
                      when coalesce(error, '') = '' then 'no reason given' else 'other' end as reason, count(*)::int as n
          from campaign_recipients where campaign_id = ${c.id}::uuid and status = 'failed' group by 1 order by 2 desc`)).rows;
        const counts = rec.length ? rec.map((r) => `${r.n} ${r.status}`).join(", ") : "no recipients";
        lines.push(`Campaign ${i + 1}: ${c.status}${c.status === "scheduled" && c.late !== null && c.late > 0 ? `, ${c.late} minutes past its send time` : ""}; ${counts}${why.length ? `; failures: ${why.map((w) => `${w.reason} ${w.n}`).join(", ")}` : ""}.`);
      }
      return lines.join("\n");
    },
  },
  {
    name: "ad_spend_by_week",
    description: "Shows ad spend recorded in each of the last few weeks, this month's total against the monthly budget, days left in the month, and where the month would end at the current pace. Amounts in NZD.",
    watchIds: ["ads-budget-month-used"],
    input: { weeks: int(1, 12) },
    database: true,
    run: async (tx, env, input) => {
      const today = nzToday(env.now);
      const w = (await tx.execute<{ wk: string; spent: string }>(sql`
        select to_char(date_trunc('week', spent_on), 'DD Mon') as wk, sum(amount_nzd) as spent
        from ads_spend where deleted_at is null and spent_on > ${today}::date - make_interval(weeks => ${Number(input.weeks)}) and spent_on <= ${today}::date
        group by date_trunc('week', spent_on) order by date_trunc('week', spent_on) desc`)).rows;
      const m = (await tx.execute<{ monthly: string | null; spent: string; day: number; days: number }>(sql`
        select (select monthly_nzd from ads_budget where id = 1) as monthly,
               coalesce((select sum(amount_nzd) from ads_spend where deleted_at is null and spent_on >= date_trunc('month', ${today}::date)::date and spent_on <= ${today}::date), 0) as spent,
               extract(day from ${today}::date)::int as day,
               extract(day from (date_trunc('month', ${today}::date) + interval '1 month - 1 day'))::int as days`)).rows[0];
      const monthly = num(m.monthly);
      const pace = num(m.day) ? (num(m.spent) / num(m.day)) * num(m.days) : 0;
      return [
        w.length ? `Weekly spend (week starting): ${w.map((r) => `${r.wk} ${nzd(r.spent)}`).join(", ")}.` : "No spend recorded in that time.",
        monthly ? `This month: ${nzd(m.spent)} of ${nzd(monthly)} budget, ${num(m.days) - num(m.day)} days left; at this pace the month ends near ${nzd(pace)}.` : "No monthly ad budget is set.",
      ].join("\n");
    },
  },
  {
    name: "sign_in_failures_by_hour",
    description: "Counts failed and successful sign-ins to GrayPortal for each of the last few hours, with how many different addresses and accounts the failures came from.",
    watchIds: ["login-failures-spike"],
    input: { hours: int(1, 48) },
    database: true,
    run: async (tx, env, input) => {
      const at = env.now.toISOString();
      const rows = (await tx.execute<{ h: string; bad: number; good: number }>(sql`
        select to_char(date_trunc('hour', occurred_at at time zone 'Pacific/Auckland'), 'DD Mon HH24:00') as h,
               count(*) filter (where success = false)::int as bad, count(*) filter (where success)::int as good
        from login_events where occurred_at >= ${at}::timestamptz - make_interval(hours => ${Number(input.hours)}) and occurred_at <= ${at}::timestamptz
        group by date_trunc('hour', occurred_at at time zone 'Pacific/Auckland') order by date_trunc('hour', occurred_at at time zone 'Pacific/Auckland') desc limit 24`)).rows;
      const d = (await tx.execute<{ ips: number; users: number }>(sql`
        select count(distinct ip_address)::int as ips, count(distinct user_id)::int as users from login_events
        where success = false and occurred_at >= ${at}::timestamptz - make_interval(hours => ${Number(input.hours)}) and occurred_at <= ${at}::timestamptz`)).rows[0];
      if (!rows.length) return `No sign-ins in the last ${plural(Number(input.hours), "hour")}.`;
      return [...rows.map((r) => `${r.h}: ${r.bad} failed, ${r.good} succeeded`), `Failures came from ${plural(num(d.ips), "address", "addresses")} and ${plural(num(d.users), "account")}.`].join("\n");
    },
  },
  {
    name: "renewal_calendar",
    description: "Groups active client engagements by when their minimum term ends (already ended, within 30, 31 to 60, 61 to 90, later) with the count and monthly NZD value in each, so renewals can be planned.",
    watchIds: ["engagement-term-ending"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const today = nzToday(env.now);
      const rows = (await tx.execute<{ band: string; n: number; monthly: string }>(sql`
        select case when min_term_end < ${today}::date then 'already ended' when min_term_end <= ${today}::date + 30 then 'within 30 days'
                    when min_term_end <= ${today}::date + 60 then '31 to 60 days' when min_term_end <= ${today}::date + 90 then '61 to 90 days' else 'later' end as band,
               count(*)::int as n, coalesce(sum(monthly_price), 0) as monthly
        from incrementum_engagements where deleted_at is null and status = 'active' and min_term_end is not null group by 1`)).rows;
      if (!rows.length) return "No active engagement has a minimum term date.";
      const by = new Map(rows.map((r) => [r.band, r]));
      return ["already ended", "within 30 days", "31 to 60 days", "61 to 90 days", "later"].map((b) => {
        const r = by.get(b);
        return `Term ends ${b}: ${plural(num(r?.n), "engagement")}, ${nzd(r?.monthly)} a month.`;
      }).join("\n");
    },
  },
  {
    name: "access_request_ages",
    description: "Counts portal access requests still waiting by how long they have waited, and how many were approved or denied in the last 30 days.",
    watchIds: ["access-requests-waiting"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const at = env.now.toISOString();
      const w = (await tx.execute<{ band: string; n: number }>(sql`
        select case when requested_at > ${at}::timestamptz - interval '1 day' then 'under 1 day' when requested_at > ${at}::timestamptz - interval '7 days' then '1 to 7 days'
                    when requested_at > ${at}::timestamptz - interval '30 days' then '8 to 30 days' else 'over 30 days' end as band, count(*)::int as n
        from portal_access_requests where status = 'pending' group by 1`)).rows;
      const d = (await tx.execute<{ approved: number; denied: number }>(sql`
        select count(*) filter (where status = 'approved')::int as approved, count(*) filter (where status = 'denied')::int as denied
        from portal_access_requests where decided_at >= ${at}::timestamptz - interval '30 days'`)).rows[0];
      const by = new Map(w.map((x) => [x.band, x.n]));
      return [`Waiting: ${["under 1 day", "1 to 7 days", "8 to 30 days", "over 30 days"].map((b) => `${b} ${num(by.get(b))}`).join(", ")}.`,
        `Decided in the last 30 days: ${num(d.approved)} approved, ${num(d.denied)} denied.`].join("\n");
    },
  },
  {
    name: "credential_age_bands",
    description: "Counts stored client logins by how long since they were last changed (under 90 days, 90 days to a year, over a year) and how many have never been rotated. Never shows what a login is for.",
    watchIds: ["credentials-not-rotated"],
    input: {},
    database: true,
    run: async (tx, env) => {
      const at = env.now.toISOString();
      const r = (await tx.execute<{ fresh: number; mid: number; old: number; never: number }>(sql`
        select count(*) filter (where coalesce(last_rotated_at, created_at) >= ${at}::timestamptz - interval '90 days')::int as fresh,
               count(*) filter (where coalesce(last_rotated_at, created_at) < ${at}::timestamptz - interval '90 days' and coalesce(last_rotated_at, created_at) >= ${at}::timestamptz - interval '365 days')::int as mid,
               count(*) filter (where coalesce(last_rotated_at, created_at) < ${at}::timestamptz - interval '365 days')::int as old,
               count(*) filter (where last_rotated_at is null)::int as never
        from credentials where deleted_at is null`)).rows[0];
      return `Changed under 90 days ago: ${num(r.fresh)}. 90 days to a year: ${num(r.mid)}. Over a year: ${num(r.old)}. Never rotated: ${num(r.never)}.`;
    },
  },
];
