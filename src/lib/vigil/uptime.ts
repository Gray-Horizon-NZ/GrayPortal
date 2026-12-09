import "server-only";
import { UPTIME_TARGETS } from "@/config/uptime";
import type { WatchDef } from "./watches";

// Website uptime watches. One per address in config/uptime.ts. The number is 1
// when the address did not answer properly, 0 when it did, and the rule is
// "above 0", so one failure opens an urgent finding (which sends the alert
// email). Up means any answer below 500 inside 4 seconds (twice, so 9 seconds at most, inside the protocol's 10). It tries twice, a few
// seconds apart, so one dropped request is not an outage. Addresses come only
// from config, never from a request.

const TRY_TIMEOUT_MS = 4_000;
const RETRY_PAUSE_MS = 1_000;

export type Probe = (url: string) => Promise<number | "error">;

export const probe: Probe = async (url) => {
  try {
    const res = await fetch(url, { method: "GET", redirect: "follow", cache: "no-store", signal: AbortSignal.timeout(TRY_TIMEOUT_MS), headers: { "user-agent": "GrayHorizon-Vigil-Uptime/1" } });
    await res.body?.cancel();
    return res.status;
  } catch {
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
    help: `Opens ${t.url} and checks it answers within 4 seconds with anything other than a server error. Tries twice before it counts as down.`,
    unit: "failed",
    defaultRule: { above: 0 },
    check: async () => {
      const r = await checkUp(t.url, doProbe, pauseMs);
      if (r.up) return { value: 0, detail: `${t.label} is answering` };
      return { value: 1, detail: r.last === "error" ? `${t.label} did not answer (no response, twice)` : `${t.label} answered with a server error (${r.last}), twice` };
    },
  }));
}
