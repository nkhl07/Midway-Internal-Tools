import { beforeEach, describe, expect, it } from "vitest";
import { findAllowedUser, isSignInAllowed } from "@/server/auth/allowlist";
import { prisma, resetDb } from "./helpers/db";

describe("sign-in allowlist", () => {
  beforeEach(async () => {
    await resetDb();
    await prisma.user.createMany({
      data: [
        { name: "Active Admin", email: "admin@club.test", role: "ADMIN" },
        { name: "Active Sender", email: "sender@club.test", role: "SENDER" },
        { name: "Former Member", email: "former@club.test", role: "SENDER", active: false },
      ],
    });
  });

  it("allows an active member with a Google-verified email", async () => {
    expect(await isSignInAllowed(prisma, { email: "sender@club.test", emailVerified: true })).toBe(true);
  });

  it("matches the email case-insensitively and ignores surrounding spaces", async () => {
    expect(await isSignInAllowed(prisma, { email: "  Sender@Club.TEST ", emailVerified: true })).toBe(true);
  });

  it("rejects an email that is not on the list", async () => {
    expect(await isSignInAllowed(prisma, { email: "stranger@gmail.com", emailVerified: true })).toBe(false);
  });

  it("rejects a deactivated member", async () => {
    expect(await isSignInAllowed(prisma, { email: "former@club.test", emailVerified: true })).toBe(false);
  });

  it("rejects an allowlisted email that Google has not verified", async () => {
    expect(await isSignInAllowed(prisma, { email: "sender@club.test", emailVerified: false })).toBe(false);
    expect(await isSignInAllowed(prisma, { email: "sender@club.test", emailVerified: undefined })).toBe(false);
  });

  it("rejects a missing email", async () => {
    expect(await isSignInAllowed(prisma, { email: null, emailVerified: true })).toBe(false);
  });

  it("returns the member's role for authorization", async () => {
    expect((await findAllowedUser(prisma, "admin@club.test"))?.role).toBe("ADMIN");
    expect((await findAllowedUser(prisma, "sender@club.test"))?.role).toBe("SENDER");
  });

  it("the database refuses a mixed-case email, so lookups stay exact", async () => {
    await expect(prisma.user.create({ data: { name: "X", email: "Mixed@Club.test" } })).rejects.toThrow();
  });
});
