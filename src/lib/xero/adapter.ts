import "server-only";
import { refreshAccessToken } from "./oauth";
import { getXeroConnectionForSync, updateXeroRefreshToken } from "@/lib/dal/xeroConnection";

const API_BASE = "https://api.xero.com/api.xro/2.0";

export type XeroInvoice = {
  InvoiceID: string;
  Type: "ACCREC" | "ACCPAY";
  Status: "DRAFT" | "SUBMITTED" | "AUTHORISED" | "PAID" | "VOIDED" | "DELETED";
  Contact: { ContactID: string; Name: string };
  Date?: string;
  DueDate?: string;
  Total?: number;
  AmountDue?: number;
  AmountPaid?: number;
  CurrencyCode?: string;
  InvoiceNumber?: string;
};

export type XeroContact = { ContactID: string; Name: string; EmailAddress?: string };

// Xero's Invoices endpoint serialises Date/DueDate as the old .NET JSON
// date format (`/Date(1785715200000+0000)/`) even under Accept:
// application/json — everything else on the object is normal JSON. Convert
// to a plain YYYY-MM-DD (UTC, since these are calendar dates, not instants)
// before it hits a Postgres `date` column, which rejects the raw form.
function parseXeroDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const match = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(raw);
  if (!match) return raw;
  return new Date(Number(match[1])).toISOString().slice(0, 10);
}

async function authedContext(): Promise<{ accessToken: string; tenantId: string } | null> {
  const connection = await getXeroConnectionForSync();
  if (!connection) return null;
  const { accessToken, refreshToken } = await refreshAccessToken(connection.refreshToken);
  // Rotating refresh token: must persist immediately, every call, or the
  // next sync's refresh fails once the old token's grace window passes.
  await updateXeroRefreshToken(refreshToken);
  return { accessToken, tenantId: connection.tenantId };
}

async function xeroGet<T>(path: string): Promise<T | null> {
  const ctx = await authedContext();
  if (!ctx) return null;
  const res = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${ctx.accessToken}`,
      "Xero-tenant-id": ctx.tenantId,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`Xero API request failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

/**
 * Sales invoices only (Type=ACCREC — accounts receivable, i.e. money owed
 * to Gray Horizon) — ACCPAY (bills Gray Horizon owes) isn't relevant to a
 * client retainer/payment snapshot. Paginates via Xero's `page` param
 * (100 rows/page) until a short page signals the end.
 */
export async function fetchAccountsReceivableInvoices(): Promise<XeroInvoice[] | null> {
  const all: XeroInvoice[] = [];
  let page = 1;
  for (;;) {
    const data = await xeroGet<{ Invoices: XeroInvoice[] }>(
      `/Invoices?where=Type%3D%3D%22ACCREC%22&page=${page}&order=UpdatedDateUTC DESC`
    );
    if (data === null) return null; // not connected
    all.push(...data.Invoices.map((inv) => ({ ...inv, Date: parseXeroDate(inv.Date), DueDate: parseXeroDate(inv.DueDate) })));
    if (data.Invoices.length < 100) break;
    page++;
  }
  return all;
}

export async function searchXeroContacts(term: string): Promise<XeroContact[] | null> {
  // Name.Contains() is case-sensitive in Xero's filter syntax — ToLower()
  // on both sides so "dm rider" still matches a contact named "DM Rider".
  const encoded = encodeURIComponent(`Name.ToLower().Contains("${term.toLowerCase()}")`);
  const data = await xeroGet<{ Contacts: XeroContact[] }>(`/Contacts?where=${encoded}`);
  return data === null ? null : data.Contacts;
}

/**
 * The email address Xero holds for each of these contacts (read-only, one request).
 * Used to send a payment reminder from the owner's own mail; Xero itself sends nothing.
 */
export async function fetchXeroContactEmails(contactIds: string[]): Promise<Map<string, string> | null> {
  const out = new Map<string, string>();
  const ids = contactIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  for (let i = 0; i < ids.length; i += 40) {
    const data = await xeroGet<{ Contacts: XeroContact[] }>(`/Contacts?IDs=${ids.slice(i, i + 40).join(",")}`);
    if (data === null) return null; // not connected
    for (const c of data.Contacts) if (c.EmailAddress) out.set(c.ContactID, c.EmailAddress);
  }
  return out;
}
