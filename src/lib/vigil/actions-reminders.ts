import "server-only";
import { sql } from "drizzle-orm";
import { auditLog, emails } from "@/lib/db/schema";
import type { Tx } from "@/lib/dal/session";
import { nzToday } from "@/lib/date";
import { sendGmail } from "@/lib/google/gmailAdapter";
import { fetchXeroContactEmails } from "@/lib/xero/adapter";

// The payment-reminder action (Vigil ADR-0031). Xero stays read-only: GrayPortal reads the
// overdue invoices and each contact's email address from Xero, then sends the reminder from
// the owner's own Gmail, in the owner's name. Every word is written here from a fixed
// template; nothing in it comes from Vigil's request. Vigil only ever says "do it".

export const REMINDER_MAX_PEOPLE = 10;
export const REMINDER_GAP_DAYS = 7;
export const REMINDER_SUBJECT_PREFIX = "Payment reminder";

export type OverdueInvoice = { number: string; amountDue: number; dueDate: string };
export type ReminderOutcome = { status: "done" | "already_done" | "failed"; result?: string; error?: string };

const clean = (s: string) => s.replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

const nz = (n: number) => `NZ$${n.toLocaleString("en-NZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-NZ", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** The fixed wording. Only the contact's name and the invoice facts are filled in, all from Xero's own data. */
export function reminderEmail(contactName: string, invoices: OverdueInvoice[]): { subject: string; body: string } {
  const one = invoices.length === 1;
  const subject = one
    ? `${REMINDER_SUBJECT_PREFIX}: invoice ${clean(invoices[0]!.number)}`
    : `${REMINDER_SUBJECT_PREFIX}: ${invoices.length} overdue invoices`;
  const lines = invoices.map((i) => `- ${clean(i.number)}: ${nz(i.amountDue)} was due on ${day(i.dueDate)}`);
  const body = [
    `Hello ${clean(contactName)},`,
    "",
    one ? "A friendly reminder that this invoice is now past its due date:" : "A friendly reminder that these invoices are now past their due date:",
    "",
    ...lines,
    "",
    "If you have already paid, please ignore this and thank you. If not, could you arrange payment at your earliest convenience? Just reply to this email if anything is unclear.",
    "",
    "Kind regards,",
    "Gray Horizon",
  ].join("\n");
  return { subject, body };
}

type Row = { contactId: string; contactName: string; number: string | null; due: string; dueDate: string };

export async function sendInvoiceReminders(tx: Tx, now: Date = new Date()): Promise<ReminderOutcome> {
  const rows = (await tx.execute<Row>(sql`
    select xero_contact_id as "contactId", contact_name as "contactName", invoice_number as "number",
           amount_due::text as "due", due_date::text as "dueDate"
    from xero_invoices
    where status = 'AUTHORISED' and amount_due > 0 and due_date < ${nzToday(now)}::date
    order by due_date, invoice_number`)).rows;
  if (!rows.length) return { status: "already_done", result: "There are no overdue invoices to remind anyone about." };

  const byContact = new Map<string, { name: string; invoices: OverdueInvoice[] }>();
  for (const r of rows) {
    const g = byContact.get(r.contactId) ?? { name: r.contactName, invoices: [] };
    g.invoices.push({ number: r.number ?? "(no number)", amountDue: Number(r.due), dueDate: r.dueDate });
    byContact.set(r.contactId, g);
  }

  const addresses = await fetchXeroContactEmails([...byContact.keys()]);
  if (addresses === null) return { status: "failed", error: "The invoicing software isn't connected." };

  let sent = 0;
  let skipped = 0;
  let stopped = false;
  for (const [contactId, group] of byContact) {
    if (sent >= REMINDER_MAX_PEOPLE) { skipped++; continue; }
    const to = addresses.get(contactId);
    if (!to || !EMAIL.test(to)) { skipped++; continue; }
    const recent = await tx.execute(sql`
      select 1 from emails
      where direction = 'outbound' and subject like ${REMINDER_SUBJECT_PREFIX + "%"}
        and ${to} = any(to_addresses) and sent_at > now() - make_interval(days => ${REMINDER_GAP_DAYS})
      limit 1`);
    if (recent.rows.length) { skipped++; continue; }

    const { subject, body } = reminderEmail(group.name, group.invoices);
    let mail;
    try {
      mail = await sendGmail({ to, subject, bodyText: body });
    } catch (err) {
      console.error("[vigil] a reminder failed to send", err);
      stopped = true;
      break;
    }
    if (!mail) return { status: "failed", error: "The owner's mail isn't connected." };
    sent++;
    const [row] = await tx.insert(emails).values({
      gmailMessageId: mail.gmailMessageId, gmailThreadId: mail.gmailThreadId, direction: "outbound",
      fromAddress: mail.from, toAddresses: [to], subject, snippet: body.slice(0, 200), sentAt: mail.sentAt,
    }).returning({ id: emails.id });
    await tx.insert(auditLog).values({
      actorUserId: null, actorType: "system", entityType: "email", entityId: row!.id, action: "create",
      fieldChanges: { subject: { old: null, new: subject }, source: { old: null, new: "Vigil, approved payment reminder" } },
    });
  }

  if (stopped) {
    return sent
      ? { status: "done", result: `Sent ${sent} payment reminder${sent === 1 ? "" : "s"}, then the mail stopped working, so the rest were not sent.` }
      : { status: "failed", error: "The mail didn't send." };
  }
  if (!sent) return { status: "already_done", result: `Nothing sent: ${skipped} skipped (no email address in the invoicing software, or reminded in the last ${REMINDER_GAP_DAYS} days).` };
  return {
    status: "done",
    result: `Sent ${sent} payment reminder${sent === 1 ? "" : "s"} from the owner's mail.${skipped ? ` ${skipped} skipped (no email address, reminded in the last ${REMINDER_GAP_DAYS} days, or over the limit of ${REMINDER_MAX_PEOPLE}).` : ""}`,
  };
}
