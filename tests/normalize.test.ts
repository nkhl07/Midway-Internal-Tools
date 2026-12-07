import { describe, expect, it } from "vitest";
import { emailDomain, normalizeDomain, normalizeEmail } from "@/server/dedup/normalize";

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  Ava.Nguyen@BrightLoop.Example \n")).toBe("ava.nguyen@brightloop.example");
  });
});

describe("normalizeDomain", () => {
  it.each([
    ["https://www.BrightLoop.example/about?x=1", "brightloop.example"],
    ["http://brightloop.example", "brightloop.example"],
    ["WWW.brightloop.example", "brightloop.example"],
    ["brightloop.example/", "brightloop.example"],
    ["brightloop.example:8080/path", "brightloop.example"],
    ["  app.brightloop.example.  ", "app.brightloop.example"],
    ["ava@brightloop.example", "brightloop.example"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeDomain(input)).toBe(expected);
  });

  it.each([[""], ["   "], ["localhost"], [null], [undefined], ["not a domain"]])("rejects %j", (input) => {
    expect(normalizeDomain(input)).toBeNull();
  });

  it("keeps wwwfoo.com intact (only a leading 'www.' label is stripped)", () => {
    expect(normalizeDomain("wwwfoo.com")).toBe("wwwfoo.com");
  });
});

describe("emailDomain", () => {
  it("returns the normalized domain", () => {
    expect(emailDomain("Ava@WWW.BrightLoop.example")).toBe("brightloop.example");
  });
  it("returns null without an @", () => {
    expect(emailDomain("nope")).toBeNull();
  });
});
