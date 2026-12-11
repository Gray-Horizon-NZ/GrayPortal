import "server-only";
import { sql } from "drizzle-orm";
import { CLOSED_STAGES } from "@/config/pipeline";
import { nzToday } from "@/lib/date";
import { oneWorkingDayBefore } from "./watches";
import type { ToolDef } from "./tools";

// Detail look-ups for Vigil (Vigil ADR-0030). Unlike the summaries in tools.ts and
// tools-ops.ts, these NAME things: a client, an invoice, a deal, and at Vigil's "full"
// level the words of a task or an email subject. They are published like every other
// tool, but Vigil's own code offers one to its AI only when the connection's data level
// allows it, so publishing them changes nothing for a connection kept private.
//
// Still never returned, at any level: an email address, a phone number, a message body,
// a note, a credential, or anything about a person who isn't a client contact.
// tests/vigil/tools.test.ts checks these against their own, shorter list of forbidden
// columns, and that no other tool touches a name.

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const num = (v: unknown) => Number(v ?? 0);
const nzd = (v: unknown) => `NZ$${Math.round(num(v)).toLocaleString("en-NZ")}`;
const int = (min: number, max: number) => ({ type: "integer" as const, min, max });
/** Names come from stored text: one line, no control characters, a sensible length */
const line = (v: unknown, max = 80) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
const limitOf = (input: Record<string, unknown>) => Math.min(10, Math.max(1, num(input.limit)));

/** The names of the detail tools, so the privacy test can tell them apart from the summaries */
export const DETAIL_TOOL_NAMES = [
  "overdue_invoices_detail", "overdue_client_tasks_detail", "quiet_deals_detail", "waiting_emails_detail",
  "client_health_detail", "access_request_detail", "overdue_client_task_titles", "waiting_email_subjects", "quiet_deal_context", "own_task_titles",
] as const;

export const DETAIL_TOOLS: readonly ToolDef[] = [
  {
    name: "overdue_invoices_detail",
    description: "Lists the oldest unpaid overdue invoices with the client's name, the invoice number, the amount owing in NZD and how many days late.",
    watchIds: ["invoices-overdue"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const today = nzToday(env.now);
      const rows = (await tx.execute<{ who: string; number: string | null; owing: string; late: number }>(sql`
        select coalesce(c.name, i.contact_name) as who, i.invoice_number as number, i.amount_due as owing, (${today}::date - i.due_date)::int as late
        from xero_invoices i left join clients c on c.id = i.client_id
        where i.status = 'AUTHORISED' and i.amount_due > 0 and i.due_date < ${today}::date
        order by i.due_date asc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No invoices are overdue.";
      return [`${plural(rows.length, "overdue invoice")}, oldest first:`, ...rows.map((r) => `${line(r.who)}, ${r.number ? line(r.number, 30) : "no number"}, ${nzd(r.owing)} owing, ${plural(num(r.late), "day")} late.`)].join("\n");
    },
  },
  {
    name: "overdue_client_tasks_detail",
    description: "Lists the most overdue client tasks with the client's name, priority, how many days late and whether anyone is assigned. It does not show the task titles.",
    watchIds: ["client-tasks-overdue"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const today = nzToday(env.now);
      const rows = (await tx.execute<{ who: string; priority: string; late: number; assigned: boolean }>(sql`
        select c.name as who, t.priority::text as priority, (${today}::date - t.due_date)::int as late, (t.assigned_to is not null) as assigned
        from tasks t join clients c on c.id = t.client_id
        where t.deleted_at is null and t.status <> 'done' and t.due_date < ${today}::date
        order by t.due_date asc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No client tasks are overdue.";
      return [`${plural(rows.length, "overdue client task")}, most late first:`, ...rows.map((r) => `${line(r.who)}: ${r.priority} priority, ${plural(num(r.late), "day")} late, ${r.assigned ? "assigned" : "nobody assigned"}.`)].join("\n");
    },
  },
  {
    name: "quiet_deals_detail",
    description: "Lists open deals past their next action date with the company's name, the stage, the value in NZD and how many days since anything happened on the deal.",
    watchIds: ["deals-gone-quiet"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const closed = [...CLOSED_STAGES];
      const now = env.now.toISOString();
      const rows = (await tx.execute<{ who: string; stage: string; value: string | null; quiet: number }>(sql`
        select co.name as who, d.stage::text as stage, d.value_nzd as value,
               floor(extract(epoch from (${now}::timestamptz - greatest(
                 d.created_at,
                 coalesce((select max(a.occurred_at) from activities a where a.deal_id = d.id and a.deleted_at is null), d.created_at),
                 coalesce((select max(e.sent_at) from emails e where e.deal_id = d.id and e.deleted_at is null), d.created_at)
               ))) / 86400)::int as quiet
        from deals d join companies co on co.id = d.company_id
        where d.deleted_at is null and d.next_action_date < ${nzToday(env.now)}::date
          and d.stage::text not in (${sql.join(closed.map((c) => sql`${c}`), sql`, `)})
        order by quiet desc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No open deals are past their next action date.";
      return [`${plural(rows.length, "quiet deal")}, quietest first:`, ...rows.map((r) => `${line(r.who)}: ${line(r.stage, 40)}, ${r.value ? nzd(r.value) : "no value"}, quiet for ${plural(num(r.quiet), "day")}.`)].join("\n");
    },
  },
  {
    name: "waiting_emails_detail",
    description: "Lists contacts whose emails have waited more than a working day for a reply with the contact's name and how many days they have waited. It does not show subjects.",
    watchIds: ["customer-emails-waiting"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const now = env.now.toISOString();
      const cutoff = oneWorkingDayBefore(env.now).toISOString();
      const rows = (await tx.execute<{ who: string; days: number }>(sql`
        select (ct.first_name || ' ' || ct.last_name) as who, floor(extract(epoch from (${now}::timestamptz - min(e.sent_at))) / 86400)::int as days
        from emails e join contacts ct on ct.id = e.contact_id
        where e.direction = 'inbound' and e.deleted_at is null and e.sent_at <= ${cutoff}::timestamptz and e.sent_at > ${now}::timestamptz - interval '30 days'
          and not exists (select 1 from emails r where r.gmail_thread_id = e.gmail_thread_id and r.direction = 'outbound' and r.deleted_at is null and r.sent_at > e.sent_at)
        group by ct.id, ct.first_name, ct.last_name order by days desc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No customer emails are waiting for a reply.";
      return [`${plural(rows.length, "contact")} waiting for a reply, longest first:`, ...rows.map((r) => `${line(r.who)}: waiting ${plural(num(r.days), "day")}.`)].join("\n");
    },
  },
  {
    name: "client_health_detail",
    description: "Lists the lowest client health scores with the client's name, the trend and the four parts of each score (payments, tasks, activity, deal momentum).",
    watchIds: ["client-health-low", "health-scores-stale"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, _env, input) => {
      const rows = (await tx.execute<{ who: string; score: string; trend: string; p: string; t: string; a: string; d: string }>(sql`
        with latest as (select distinct on (h.client_id) h.* from client_health_scores h order by h.client_id, h.computed_at desc)
        select c.name as who, l.score, l.trend::text as trend, l.payment_component as p, l.task_component as t, l.activity_component as a, l.deal_momentum_component as d
        from latest l join clients c on c.id = l.client_id order by l.score asc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No client has a health score yet.";
      return ["Lowest client health scores out of 100:", ...rows.map((r) => `${line(r.who)}: ${Math.round(num(r.score))}, ${line(r.trend, 20)}. Payments ${Math.round(num(r.p))}, tasks ${Math.round(num(r.t))}, activity ${Math.round(num(r.a))}, deals ${Math.round(num(r.d))}.`)].join("\n");
    },
  },
  {
    name: "access_request_detail",
    description: "Lists portal access requests still waiting with the client's name, the name the person gave and how many days the request has waited. It does not show email addresses.",
    watchIds: ["access-requests-waiting"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const rows = (await tx.execute<{ client: string; who: string | null; days: number }>(sql`
        select c.name as client, r.display_name as who, floor(extract(epoch from (${env.now.toISOString()}::timestamptz - r.requested_at)) / 86400)::int as days
        from portal_access_requests r join clients c on c.id = r.client_id
        where r.status = 'pending' order by r.requested_at asc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No portal access requests are waiting.";
      return [`${plural(rows.length, "portal access request")} waiting, oldest first:`, ...rows.map((r) => `${line(r.client)}: ${r.who ? line(r.who, 60) : "no name given"}, waiting ${plural(num(r.days), "day")}.`)].join("\n");
    },
  },
  {
    name: "overdue_client_task_titles",
    description: "Lists the most overdue client tasks with the client's name, the task's title, how many days late and the first name of who it is assigned to.",
    watchIds: ["client-tasks-overdue"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const today = nzToday(env.now);
      const rows = (await tx.execute<{ who: string; title: string; late: number; owner: string | null }>(sql`
        select c.name as who, t.title, (${today}::date - t.due_date)::int as late, split_part(u.display_name, ' ', 1) as owner
        from tasks t join clients c on c.id = t.client_id left join users u on u.id = t.assigned_to
        where t.deleted_at is null and t.status <> 'done' and t.due_date < ${today}::date
        order by t.due_date asc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No client tasks are overdue.";
      return [`${plural(rows.length, "overdue client task")}, most late first:`, ...rows.map((r) => `${line(r.who)}: "${line(r.title, 120)}", ${plural(num(r.late), "day")} late, ${r.owner ? line(r.owner, 30) : "nobody assigned"}.`)].join("\n");
    },
  },
  {
    name: "own_task_titles",
    description: "Lists Gray Horizon's own tasks (not client tasks) that are due today or overdue, with the task's title, priority and how many days late. High priority and the most late come first. Due dates have no time of day.",
    watchIds: ["own-tasks-due"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const today = nzToday(env.now);
      const rows = (await tx.execute<{ title: string; priority: string; late: number }>(sql`
        select t.title, t.priority::text as priority, (${today}::date - t.due_date)::int as late
        from tasks t
        where t.deleted_at is null and t.client_id is null and t.internal_list is not null
          and t.status <> 'done' and t.due_date <= ${today}::date
        order by (t.priority = 'high') desc, t.due_date asc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "None of your own tasks are due or overdue.";
      return [`${plural(rows.length, "of your own task")} due or overdue, high priority and most late first:`, ...rows.map((r) => `"${line(r.title, 120)}": ${r.priority} priority, ${num(r.late) > 0 ? `${plural(num(r.late), "day")} late` : "due today"}.`)].join("\n");
    },
  },
  {
    name: "waiting_email_subjects",
    description: "Lists customer emails waiting for a reply with the contact's name, the email's subject line and how many days it has waited. It does not show the message itself.",
    watchIds: ["customer-emails-waiting"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const now = env.now.toISOString();
      const cutoff = oneWorkingDayBefore(env.now).toISOString();
      const rows = (await tx.execute<{ who: string; subject: string | null; days: number }>(sql`
        select (ct.first_name || ' ' || ct.last_name) as who, e.subject, floor(extract(epoch from (${now}::timestamptz - e.sent_at)) / 86400)::int as days
        from emails e join contacts ct on ct.id = e.contact_id
        where e.direction = 'inbound' and e.deleted_at is null and e.sent_at <= ${cutoff}::timestamptz and e.sent_at > ${now}::timestamptz - interval '30 days'
          and not exists (select 1 from emails r where r.gmail_thread_id = e.gmail_thread_id and r.direction = 'outbound' and r.deleted_at is null and r.sent_at > e.sent_at)
        order by e.sent_at asc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No customer emails are waiting for a reply.";
      return [`${plural(rows.length, "email")} waiting for a reply, oldest first:`, ...rows.map((r) => `${line(r.who)}: "${r.subject ? line(r.subject, 120) : "no subject"}", waiting ${plural(num(r.days), "day")}.`)].join("\n");
    },
  },
  {
    name: "quiet_deal_context",
    description: "For quiet open deals: the company's name, the deal's planned next action in words and the kind and date of the last activity on it.",
    watchIds: ["deals-gone-quiet"],
    input: { limit: int(1, 10) },
    database: true,
    run: async (tx, env, input) => {
      const closed = [...CLOSED_STAGES];
      const rows = (await tx.execute<{ who: string; next: string; due: string; kind: string | null; at: string | null }>(sql`
        select co.name as who, d.next_action as next, d.next_action_date::text as due,
               (select a.type::text from activities a where a.deal_id = d.id and a.deleted_at is null order by a.occurred_at desc limit 1) as kind,
               (select a.occurred_at::date::text from activities a where a.deal_id = d.id and a.deleted_at is null order by a.occurred_at desc limit 1) as at
        from deals d join companies co on co.id = d.company_id
        where d.deleted_at is null and d.next_action_date < ${nzToday(env.now)}::date
          and d.stage::text not in (${sql.join(closed.map((c) => sql`${c}`), sql`, `)})
        order by d.next_action_date asc limit ${limitOf(input)}`)).rows;
      if (!rows.length) return "No open deals are past their next action date.";
      return [`${plural(rows.length, "quiet deal")}, longest overdue first:`, ...rows.map((r) => `${line(r.who)}: next action "${line(r.next, 140)}" was due ${r.due}; last activity ${r.kind ? `${line(r.kind, 30)} on ${r.at}` : "none"}.`)].join("\n");
    },
  },
];
