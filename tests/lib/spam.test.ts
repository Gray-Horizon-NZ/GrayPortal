import { describe, it, expect } from "vitest";
import { spamReason, turnstileOk } from "@/lib/spam";

describe("spam screen", () => {
  it("lets a normal enquiry through", () => {
    expect(spamReason({ name: "Kim Lee", business: "Lee Plumbing", email: "kim@leeplumbing.co.nz", message: "Keen to chat about Osseus. See https://leeplumbing.co.nz" })).toBeNull();
    expect(spamReason({ name: "Tiffany Manu", email: "info@partyatyours.co.nz" })).toBeNull();
  });
  it("flags throwaway email, links in names, junk names", () => {
    expect(spamReason({ email: "x@mailinator.com" })).toBe("disposable email");
    expect(spamReason({ name: "Buy http://spam.biz" })).toBe("link or markup in name");
    expect(spamReason({ name: "aaaaaa" })).toBe("name is not a name");
    expect(spamReason({ business: "12345" })).toBe("name is not a name");
  });
  it("flags link spam and SEO pitches, not a single mention", () => {
    expect(spamReason({ message: "http://a.com http://b.com http://c.com" })).toBe("many links in message");
    expect(spamReason({ message: "We offer SEO services and backlinks" })).toBe("spam wording");
    expect(spamReason({ message: "Do you do SEO services?" })).toBeNull();
  });
  it("flags a long non-Latin message", () => {
    expect(spamReason({ message: "Привет, мы предлагаем вам лучшие услуги продвижения сайтов" })).toBe("non-English message");
  });
  it("turnstile passes when no secret is set", async () => {
    delete process.env.TURNSTILE_SECRET;
    expect(await turnstileOk(undefined)).toBe(true);
    process.env.TURNSTILE_SECRET = "x";
    expect(await turnstileOk(undefined)).toBe(false);
    delete process.env.TURNSTILE_SECRET;
  });
});
