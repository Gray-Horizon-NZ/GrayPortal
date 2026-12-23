// Server-side spam screen for the public lead intakes (/api/leads and the
// Osseus link's website.enquiry / walkthrough.requested). Deliberately
// conservative: a false positive loses a real enquiry, so it only flags
// things a real NZ small-business owner almost never sends. Callers answer
// "ok" either way, so a bot never learns what tripped it.

export type SpamInput = {
  name?: string | null;
  business?: string | null;
  email?: string | null;
  message?: string | null;
  website?: string | null;
};

// Throwaway-inbox providers. Not exhaustive; the common ones.
const DISPOSABLE = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.net", "10minutemail.com", "tempmail.com", "temp-mail.org",
  "throwawaymail.com", "yopmail.com", "trashmail.com", "sharklasers.com", "getnada.com", "dispostable.com",
  "maildrop.cc", "fakeinbox.com", "mailnesia.com", "mintemail.com", "mohmal.com", "tempail.com", "emailondeck.com",
]);

const SPAM_PHRASES = [
  "backlink", "guest post", "seo services", "rank #1", "first page of google", "crypto", "bitcoin", "casino", "viagra",
  "forex", "loan offer", "telegram", "whatsapp me", "click here", "free followers", "make money online", "adult",
  "we can offer you", "dear sir", "dear business owner", "web design services", "increase your traffic",
];

const URL_RE = /(https?:\/\/|www\.)\S+/gi;

export function spamReason(i: SpamInput): string | null {
  const name = (i.name ?? "").trim();
  const business = (i.business ?? "").trim();
  const message = i.message ?? "";
  const email = (i.email ?? "").trim().toLowerCase();

  const domain = email.split("@")[1];
  if (domain && DISPOSABLE.has(domain)) return "disposable email";

  // A person's name or business name that is a link or contains markup
  if (/https?:\/\/|www\.|[<>]/i.test(name) || /https?:\/\/|www\.|[<>]/i.test(business)) return "link or markup in name";

  // Same character repeated, or no letters at all
  for (const v of [name, business]) {
    if (v && (/^(.)\1{3,}$/.test(v) || !/\p{L}/u.test(v))) return "name is not a name";
  }

  const links = message.match(URL_RE)?.length ?? 0;
  if (links >= 3) return "many links in message";

  const lower = message.toLowerCase();
  const hits = SPAM_PHRASES.filter((p) => lower.includes(p)).length;
  if (hits >= 2 || (hits >= 1 && links >= 1)) return "spam wording";

  // Mostly non-Latin text from a form that is only offered in English
  const letters = message.match(/\p{L}/gu) ?? [];
  if (letters.length >= 20) {
    const latin = letters.filter((c) => /\p{Script=Latin}/u.test(c)).length;
    if (latin / letters.length < 0.3) return "non-English message";
  }

  return null;
}

/**
 * Cloudflare Turnstile check for the website form. Opt-in: with no
 * TURNSTILE_SECRET set this passes everything, so nothing breaks before the
 * site's form sends a token.
 */
export async function turnstileOk(token: unknown, ip?: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET;
  if (!secret) return true;
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) }),
    });
    const j = (await res.json()) as { success?: boolean };
    return j.success === true;
  } catch {
    return false;
  }
}
