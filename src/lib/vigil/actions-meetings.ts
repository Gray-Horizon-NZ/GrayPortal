import "server-only";
import { createHash } from "node:crypto";
import { createMeetingWithMeet } from "@/lib/google/adapter";
import type { ToolArgument } from "./tools";
import type { ActOutcome } from "./actions";

// The schedule-a-meeting action (Vigil ADR-0033). Vigil sends a name, an email address, a start
// time and a length; GrayPortal books an event with a Google Meet link on the owner's calendar
// and Google emails the invite. Every word of the event (title, description) is written here.
// The three free-form values are checked in full: a name and an address are short and plain,
// the time is New Zealand local time inside working hours, and nothing is booked on a clash.
// Vigil only offers an address the owner typed in their own text, and only after a yes by text;
// this file checks the shape, that Vigil's side checks the source.

export const MEETING_TZ = "Pacific/Auckland";
export const MEETING_MAX_DAYS_AHEAD = 60;
/** Working hours the meeting must sit inside, local time, Monday to Friday */
export const MEETING_DAY_START_HOUR = 8;
export const MEETING_DAY_END_HOUR = 18;
export const MEETING_MINUTES = ["15", "30", "60"] as const;

const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const NAME = /^[\p{L}][\p{L}\p{M} .'-]{0,79}$/u;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export const validEmail = (s: string): boolean => s.length <= 254 && EMAIL.test(s);
export const validName = (s: string): boolean => NAME.test(s.trim()) && s.trim().length > 0;

/** Does this value fit this argument's kind and range? Used for every action's input. */
export function valueFits(arg: ToolArgument, v: unknown): boolean {
  if (arg.type === "enum") return typeof v === "string" && arg.values.includes(v);
  if (arg.type === "email") return typeof v === "string" && validEmail(v);
  if (arg.type === "name") return typeof v === "string" && validName(v);
  if (arg.type === "datetime") return typeof v === "string" && DATETIME.test(v) && parseLocal(v) !== null;
  return false;
}

type Parts = { y: number; mo: number; d: number; h: number; mi: number };

function parseLocal(s: string): Parts | null {
  const m = DATETIME.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d || h > 23 || mi > 59) return null;
  return { y, mo, d, h, mi };
}

/** Minutes the New Zealand clock is ahead of UTC at this instant (handles daylight saving) */
function offsetMinutes(at: Date): number {
  const f = new Intl.DateTimeFormat("en-NZ", { timeZone: MEETING_TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  return Math.round((asUtc - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** New Zealand wall-clock time to the real instant. Null for a time that doesn't exist (the spring-forward gap). */
export function nzLocalToInstant(s: string): Date | null {
  const p = parseLocal(s);
  if (!p) return null;
  const naive = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
  let guess = new Date(naive - offsetMinutes(new Date(naive)) * 60_000);
  guess = new Date(naive - offsetMinutes(guess) * 60_000);
  // Round trip: if it doesn't read back the same, the time falls in the clock gap
  const back = new Intl.DateTimeFormat("en-NZ", { timeZone: MEETING_TZ, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).format(guess);
  return back === `${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}` ? guess : null;
}

/** Why this start and length can't be booked, or null if they can */
export function whyNotBookable(start: string, minutes: number, now: Date): string | null {
  const at = nzLocalToInstant(start);
  if (!at) return "That isn't a real time.";
  if (at.getTime() <= now.getTime() + 15 * 60_000) return "That time is too soon or already past.";
  if (at.getTime() > now.getTime() + MEETING_MAX_DAYS_AHEAD * 86_400_000) return `Meetings can only be booked up to ${MEETING_MAX_DAYS_AHEAD} days ahead.`;
  const p = parseLocal(start)!;
  const dow = new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay();
  if (dow === 0 || dow === 6) return "That's a weekend.";
  const startMin = p.h * 60 + p.mi;
  if (startMin < MEETING_DAY_START_HOUR * 60 || startMin + minutes > MEETING_DAY_END_HOUR * 60) return `Meetings need to fit between ${MEETING_DAY_START_HOUR}am and ${MEETING_DAY_END_HOUR - 12}pm on a weekday.`;
  return null;
}

const firstName = (full: string) => full.trim().split(/\s+/)[0]!.slice(0, 40);
const display = (at: Date) =>
  new Intl.DateTimeFormat("en-NZ", { timeZone: MEETING_TZ, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(at);

export async function scheduleMeeting(input: Record<string, string>, now: Date = new Date()): Promise<ActOutcome> {
  const { name, email, start, minutes } = input;
  // Re-checked here as well as at the door: this function is the last line before an email goes to a stranger
  if (!name || !email || !start || !minutes || !validName(name) || !validEmail(email) || !(MEETING_MINUTES as readonly string[]).includes(minutes)) return { status: "refused" };
  const why = whyNotBookable(start, Number(minutes), now);
  if (why) return { status: "refused", result: why };
  const startAt = nzLocalToInstant(start)!;
  const endAt = new Date(startAt.getTime() + Number(minutes) * 60_000);
  const requestId = `gh-${createHash("sha256").update([email.toLowerCase(), start, minutes].join("|")).digest("hex").slice(0, 32)}`;
  try {
    const r = await createMeetingWithMeet({
      title: `Gray Horizon meeting with ${firstName(name)}`,
      description: "Booked by Vigil at the owner's request.",
      startIso: startAt.toISOString(),
      endIso: endAt.toISOString(),
      timeZone: MEETING_TZ,
      attendee: { email, displayName: name.trim() },
      requestId,
    });
    if (r.status === "not_connected") return { status: "failed", error: "Google isn't connected to GrayPortal." };
    if (r.status === "busy") return { status: "refused", result: "That time clashes with something already in the calendar. Nothing was booked." };
    return { status: "done", result: `Booked ${minutes} minutes with ${firstName(name)} on ${display(startAt)}. The invite${r.meetLink ? ` and Meet link (${r.meetLink})` : ""} went to ${email}.` };
  } catch (err) {
    const code = (err as { code?: number; status?: number })?.code ?? (err as { status?: number })?.status;
    console.error("[vigil] a meeting failed", err);
    return { status: "failed", error: code === 403 ? "Google hasn't given GrayPortal permission to book yet. Reconnect Google in GrayPortal's settings once." : "Google didn't take the booking." };
  }
}
