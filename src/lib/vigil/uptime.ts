import "server-only";
import { UPTIME_TARGETS } from "@/config/uptime";
import type { WatchDef } from "./watches";

// Website uptime watches. One per address in config/uptime.ts. The number is 1
// when the address did not answer properly, 0 when it did, and the rule is
// "above 0", so one failure opens an urgent finding (which sends the alert
// email). Up means any answer below 500 inside 4.5 seconds. It tries twice, a moment apart (9.2 seconds at most, inside the
// protocol's 10), so a cold start or one dropped request is not an outage. Why a try failed (kind only, never a body) goes to the server log. Addresses come only
// from config, never from a request.

export const TRY_TIMEOUT_MS = 4_500;
const RETRY_PAUSE_MS = 200;

export type Probe = (url: string) => Promise<number | "error">;

/** What went wrong, in a word: logged on the server so a false alarm can be traced. */
export function failureKind(err: unknown): string {
  const e = err as { name?: string; code?: string; cause?: { code?: string } } | null;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timeout";
  const code = e?.cause?.code ?? e?.code;
  return typeof code === "string" && /^[A-Z0-9_]{3,40}$/.test(code) ? code.toLowerCase() : "network";
}

export const probe: Probe = async (url) => {
  const started = Date.now();
  try {
    const res = await fetch(url, { method: "GET", redirect: "follow", cache: "no-store", signal: AbortSignal.timeout(TRY_TIMEOUT_MS), headers: { "user-agent": "GrayHorizon-Vigil-Uptime/1" } });
    await res.body?.cancel();
    if (res.status >= 500) console.warn(JSON.stringify({ event: "vigil_uptime_try_failed", url, kind: `status_${res.status}`, ms: Date.now() - started }));
    return res.status;
  } catch (err) {
    console.warn(JSON.stringify({ event: "vigil_uptime_try_failed", url, kind: failureKind(err), ms: Date.now() - started }));
    return "error";
  }
};

export async function checkUp(url: string, doProbe: Probe = probe, pauseMs = RETRY_PAUSE_MS) {
  let last = await doProbe(url);
  if (typeof last === "number" && last < 500) return { up: true, last };
  await new Promise((r) => setTimeout(r, pauseMs));
  last = await doProbe(url);
  return { up: typeof last === "number" && last < 500, last };
}

export function uptimeWatches(targets = UPTIME_TARGETS, doProbe: Probe = probe, pauseMs = RETRY_PAUSE_MS): WatchDef[] {
  return targets.map((t) => ({
    id: `uptime-${t.id}`,
    label: `${t.label} is not answering`,
    severity: "urgent" as const,
    help: `Opens ${t.url} and checks it answers within 4.5 seconds with anything other than a server error. Tries twice before it counts as down.`,
    unit: "failed",
    defaultRule: { above: 0 },
    check: async () => {
      const r = await checkUp(t.url, doProbe, pauseMs);
      if (r.up) return { value: 0, detail: `${t.label} is answering` };
      return { value: 1, detail: r.last === "error" ? `${t.label} did not answer (no response, twice)` : `${t.label} answered with a server error (${r.last}), twice` };
    },
  }));
}
