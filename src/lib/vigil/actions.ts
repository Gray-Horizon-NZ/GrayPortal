import "server-only";
import { sql } from "drizzle-orm";
import { auditLog, tasks } from "@/lib/db/schema";
import type { Tx } from "@/lib/dal/session";
import type { ToolArgument } from "./tools";
import { WATCHES } from "./watches";
import { sendInvoiceReminders } from "./actions-reminders";
import { draftRepliesToWaitingEmails } from "./actions-drafts";
import { scheduleMeeting, valueFits } from "./actions-meetings";

// What Vigil may ask GrayPortal to do (Vigil SOURCE-PROTOCOL 6c and 6d, ADR-0019, ADR-0031).
//
// An action is a named, fixed change. Vigil sends only a name and, here, which of our own
// watches a task is about. Every word that lands in GrayPortal (a task's title) is written
// here, never taken from the request. Nothing is published, and nothing runs, unless the
// owner has switched "Let Vigil make changes" on (vigil_source_settings, off by default).
//
// Payment reminders are sent from the owner's own Gmail (Xero's grant stays read-only; Xero
// only supplies the overdue invoices and each contact's address), from a fixed template.
//
// Draft replies are left in the owner's Gmail Drafts (needs the gmail.compose grant, given by
// reconnecting Google once). Nothing is sent; the owner reads and sends them.

export const ACT_LIMIT_PER_HOUR = 10;
export const ACT_TIMEOUT_MS = 15_000;

export type ActionDef = {
  name: string;
  description: string;
  watchIds: string[];
  input: Record<string, ToolArgument>;
  run: (tx: Tx, input: Record<string, string>) => Promise<ActOutcome>;
  /** Longer than the default for an action that sends several emails. */
  timeoutMs?: number;
};
export type ActOutcome = { status: "done" | "already_done" | "refused" | "failed"; result?: string; error?: string };

/** The watches a follow-up task makes sense for: the ones a person acts on. Each must be a real watch (tested). */
export const FOLLOWUP_WATCHES = [
  "client-tasks-overdue", "deals-gone-quiet", "customer-emails-waiting", "invoices-overdue", "client-health-low", "access-requests-waiting",
] as const;

const labelOf = (watchId: string): string | null => WATCHES.find((w) => w.id === watchId)?.label ?? null;

async function addFollowupTask(tx: Tx, input: Record<string, string>): Promise<ActOutcome> {
  const label = labelOf(input.watchId ?? "");
  if (!label) return { status: "refused" };
  const title = `Vigil: check ${label}`.slice(0, 300);
  const open = await tx.execute<{ id: string }>(sql`
    select id from tasks where title = ${title} and status <> 'done' and deleted_at is null limit 1`);
  if (open.rows.length) return { status: "already_done", result: "A task for this is already open." };
  const [row] = await tx.insert(tasks).values({ title, internalList: "gray_horizon" }).returning({ id: tasks.id });
  await tx.insert(auditLog).values({
    actorUserId: null, actorType: "system", entityType: "task", entityId: row!.id, action: "create",
    fieldChanges: { title: { old: null, new: title }, source: { old: null, new: "Vigil, approved" } },
  });
  return { status: "done", result: "Task added to the Gray Horizon list." };
}

export const ACTIONS: readonly ActionDef[] = [
  {
    name: "add_followup_task",
    description: "Adds a task to Gray Horizon's own task list to look at what a watch flagged. Worded here from a fixed template.",
    watchIds: [...FOLLOWUP_WATCHES],
    input: { watchId: { type: "enum", values: [...FOLLOWUP_WATCHES] } },
    run: addFollowupTask,
  },
  {
    name: "send_invoice_reminders",
    description: "Sends a payment reminder, from the owner's own email and a fixed template, to each client with an overdue invoice: at most 10 people, none reminded in the last 7 days.",
    watchIds: ["invoices-overdue"],
    input: {},
    run: (tx) => sendInvoiceReminders(tx),
    timeoutMs: 60_000,
  },
  {
    name: "draft_replies_to_waiting_emails",
    description: "Leaves a short draft reply, from a fixed template, in the owner's email Drafts for each customer email waiting for an answer: at most 10, none already drafted. Nothing is sent.",
    watchIds: ["customer-emails-waiting"],
    input: {},
    run: (tx) => draftRepliesToWaitingEmails(tx),
    timeoutMs: 60_000,
  },
  {
    name: "schedule_meeting",
    description: "Books a Google Calendar event with a Google Meet link on the owner's calendar and invites one person by email. The title is fixed; nothing is booked if the time clashes.",
    watchIds: [],
    input: { name: { type: "name" }, email: { type: "email" }, start: { type: "datetime" }, minutes: { type: "enum", values: ["15", "30", "60"] } },
    run: (_tx, input) => scheduleMeeting(input),
    timeoutMs: 30_000,
  },
];

/** The owner's switch. Read straight from the row, so anything odd can only mean "off". */
export async function actionsSwitchedOn(tx: Tx): Promise<boolean> {
  const r = await tx.execute<{ on: boolean }>(sql`select actions_on as "on" from vigil_source_settings where only_row`);
  return r.rows[0]?.on === true;
}

export function publishedActionList(on: boolean, defs: readonly ActionDef[] = ACTIONS) {
  return on ? defs.map((a) => ({ name: a.name, description: a.description, watchIds: a.watchIds, input: a.input })) : [];
}

/** Input must be exactly the published shape: the named keys, each with a listed value, and nothing else. */
export function inputMatches(a: ActionDef, input: unknown): input is Record<string, string> {
  const spec = Object.entries(a.input);
  if (input === undefined || input === null) return spec.length === 0;
  if (typeof input !== "object" || Array.isArray(input)) return false;
  const given = Object.entries(input as Record<string, unknown>);
  if (given.length !== spec.length) return false;
  return given.every(([k, v]) => {
    const arg = Object.hasOwn(a.input, k) ? a.input[k] : undefined;
    return !!arg && valueFits(arg, v);
  });
}

export type ActRequest = { action: string; input?: unknown; idempotencyKey: string; approval: { name: string; channel: "text" | "app"; at: string } | null };
export type ActReply = { kind: "answer"; outcome: ActOutcome } | { kind: "too_many" };

/**
 * One act, in one transaction under an advisory lock on the key, so two copies of the same
 * request can't both run: the second finds the first's row and gets its answer back.
 */
export async function runAct(tx: Tx, keyId: string, req: ActRequest, defs: readonly ActionDef[] = ACTIONS): Promise<ActReply> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${keyId}:${req.idempotencyKey}`}))`);
  const seen = (await tx.execute<{ status: ActOutcome["status"]; result: string | null }>(sql`
    select status, result from vigil_act_log where key_id = ${keyId} and idempotency_key = ${req.idempotencyKey}`)).rows[0];
  if (seen) return { kind: "answer", outcome: { status: seen.status, ...(seen.result ? { result: seen.result } : {}) } };

  const recent = (await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from vigil_act_log where key_id = ${keyId} and created_at > now() - interval '1 hour'`)).rows[0]?.n ?? 0;
  if (recent >= ACT_LIMIT_PER_HOUR) return { kind: "too_many" };

  const on = await actionsSwitchedOn(tx);
  const def = publishedActionList(on, defs).length ? defs.find((a) => a.name === req.action) : undefined;
  let outcome: ActOutcome;
  if (!def || !inputMatches(def, req.input)) {
    outcome = { status: "refused" };
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      outcome = await Promise.race([
        def.run(tx, (req.input ?? {}) as Record<string, string>),
        new Promise<ActOutcome>((resolve) => { timer = setTimeout(() => resolve({ status: "failed", error: "It took too long." }), def.timeoutMs ?? ACT_TIMEOUT_MS); }),
      ]);
    } catch (err) {
      console.error("[vigil] an act failed", err);
      outcome = { status: "failed", error: "It didn't finish." };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const text = outcome.result ?? outcome.error ?? null;
  const approval = req.approval ? { name: req.approval.name, channel: req.approval.channel, at: req.approval.at } : null;
  const row = (await tx.execute<{ id: string }>(sql`
    insert into vigil_act_log (key_id, idempotency_key, action, status, result, approval)
    values (${keyId}, ${req.idempotencyKey}, ${req.action.slice(0, 60)}, ${outcome.status}, ${text ? text.slice(0, 500) : null}, ${approval ? JSON.stringify(approval) : null}::jsonb)
    returning id`)).rows[0]!;
  // GrayPortal's own record of what Vigil did and who said yes
  await tx.insert(auditLog).values({
    actorUserId: null, actorType: "system", entityType: "vigil_action", entityId: row.id, action: "create",
    fieldChanges: {
      action: { old: null, new: req.action.slice(0, 60) },
      status: { old: null, new: outcome.status },
      approval: { old: null, new: approval ? `${approval.name} by ${approval.channel} at ${approval.at}` : "none needed" },
    },
  });
  return { kind: "answer", outcome };
}
