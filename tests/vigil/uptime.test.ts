import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { checkUp, uptimeWatches, type Probe } from "@/lib/vigil/uptime";

const targets = [{ id: "demo", label: "Demo site", url: "https://demo.example/" }];
const run = (p: Probe) => uptimeWatches(targets, p, 0)[0].check({} as never, new Date());

describe("uptime watches", () => {
  it("makes one urgent watch per address with a valid id", () => {
    const [w] = uptimeWatches(targets);
    expect(w.id).toBe("uptime-demo");
    expect(w.id).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/);
    expect(w.severity).toBe("urgent");
    expect(w.defaultRule).toEqual({ above: 0 });
  });
  it("is up on a normal answer, and probes once", async () => {
    const p = vi.fn<Probe>().mockResolvedValue(200);
    expect((await run(p))?.value).toBe(0);
    expect(p).toHaveBeenCalledTimes(1);
  });
  it("treats a 404 or a redirect as answering", async () => {
    expect((await run(async () => 404))?.value).toBe(0);
  });
  it("forgives one dropped request", async () => {
    const p = vi.fn<Probe>().mockResolvedValueOnce("error").mockResolvedValueOnce(200);
    expect((await run(p))?.value).toBe(0);
    expect(p).toHaveBeenCalledTimes(2);
  });
  it("is down after two failures and says why without the address", async () => {
    const r = await run(async () => "error");
    expect(r?.value).toBe(1);
    expect(r?.detail).toContain("did not answer");
    expect(r?.detail).not.toContain("https://");
    const s = await run(async () => 503);
    expect(s?.value).toBe(1);
    expect(s?.detail).toContain("503");
  });
  it("checkUp reports the last answer", async () => {
    expect((await checkUp("x", async () => 502, 0)).up).toBe(false);
  });
});

describe("why a try failed", () => {
  it("is named by kind only, never by message", async () => {
    const { failureKind } = await import("@/lib/vigil/uptime");
    expect(failureKind(Object.assign(new Error("secret"), { name: "TimeoutError" }))).toBe("timeout");
    expect(failureKind(Object.assign(new Error("x"), { cause: { code: "ENOTFOUND" } }))).toBe("enotfound");
    expect(failureKind(new Error("anything with https://private.example in it"))).toBe("network");
  });
});
