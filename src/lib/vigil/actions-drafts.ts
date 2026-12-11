import "server-only";
import { sql } from "drizzle-orm";
import { auditLog } from "@/lib/db/schema";
import type { Tx } from "@/lib/dal/session";
import { createGmailDraftReply } from "@/lib/google/gmailAdapter";
import { oneWorkingDayBefore } from "./watches";

// The draft-replies action (Vigil ADR-0031). For each customer email still waiting for an
// answer, a short draft is left in the owner's Gmail Drafts, in the same thread. Nothing is
// sent: the owner reads, edits and sends it. The wording is fixed here; nothing in it comes
// from Vigil's request or from the customer's email.

export const DRAFT_MAX = 10;
export const DRAFT_ENTITY = "vigil_draft";

export type DraftOutcome = { status: "done" | "already_done" | "failed"; result?: string; error?: string };

const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const clean = (s: string) => s.replace(/[\r\n\t]+/g, " ").trim();

export function draftReply(firstName: string | null, subject: string | null): { subject: string; body: string } {
  const base = clean(subject ?? "").slice(0, 150);
  const re = !base ? "Re: your email" : /^re:/i.test(base) ? base : `Re: ${base}`;
  const body = [
    firstName ? `Hi ${clean(firstName).slice(0, 60)},` : "Hi,",
    "",
    "Thanks for your email, and sorry for the wait. I'll look into this and come back to you properly soon.",
    "",
    "Kind regards,",
    "Gray Horizon",
  ].join("\n");
  return { subject: re, body };
}

type Row = { id: string; threadId: string; messageId: string; from: string; subject: string | null; firstName: string | null };

export async function draftRepliesToWaitingEmails(tx: Tx, now: Date = new Date()): Promise<DraftOutcome> {
  const cutoff = oneWorkingDayBefore(now).toISOString();
  const rows = (await tx.execute<Row>(sql`
    select e.id, e.gmail_thread_id as "threadId", e.gmail_message_id as "messageId", e.from_address as "from",
           e.subject, c.first_name as "firstName"
    from emails e
    join contacts c on c.id = e.contact_id
    where e.direction = 'inbound' and e.deleted_at is null
      and e.sent_at <= ${cutoff}::timestamptz and e.sent_at > ${now.toISOString()}::timestamptz - interval '30 days'
      and not exists (
        select 1 from emails r where r.gmail_thread_id = e.gmail_thread_id and r.direction = 'outbound'
          and r.deleted_at is null and r.sent_at > e.sent_at)
      and not exists (select 1 from audit_log a where a.entity_type = ${DRAFT_ENTITY} and a.entity_id = e.id::text)
    order by e.sent_at
    limit ${DRAFT_MAX}`)).rows;
  if (!rows.length) return { status: "already_done", result: "No waiting emails need a draft: there are none, or each already has one." };

  let made = 0;
  let skipped = 0;
  let stopped: string | null = null;
  for (const r of rows) {
    if (!EMAIL.test(r.from)) { skipped++; continue; }
    const { subject, body } = draftReply(r.firstName, r.subject);
    let draft;
    try {
      draft = await createGmailDraftReply({ threadId: r.threadId, replyToGmailMessageId: r.messageId, to: r.from, subject, bodyText: body });
    } catch (err) {
      const code = (err as { code?: number; status?: number })?.code ?? (err as { status?: number })?.status;
      console.error("[vigil] a draft failed", err);
      stopped = code === 403 ? "Google hasn't given GrayPortal permission to make drafts yet. Reconnect Google in GrayPortal's settings once." : "The mail didn't take the draft.";
      break;
    }
    if (!draft) return { status: "failed", error: "The owner's mail isn't connected." };
    made++;
    await tx.insert(auditLog).values({
      actorUserId: null, actorType: "system", entityType: DRAFT_ENTITY, entityId: r.id, action: "create",
      fieldChanges: { draft: { old: null, new: "left in Drafts, not sent" }, source: { old: null, new: "Vigil, approved draft reply" } },
    });
  }
  if (stopped) {
    return made
      ? { status: "done", result: `Left ${made} draft${made === 1 ? "" : "s"} in your Drafts, then it stopped: ${stopped}` }
      : { status: "failed", error: stopped };
  }
  if (!made) return { status: "already_done", result: `No drafts made: ${skipped} had no usable address.` };
  return { status: "done", result: `Left ${made} draft${made === 1 ? "" : "s"} in your Gmail Drafts to check. Nothing was sent.${skipped ? ` ${skipped} skipped.` : ""}` };
}
