import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";
import { findAllowedUser, isSignInAllowed } from "@/server/auth/allowlist";
import { prisma } from "@/server/db";
import { getEnv } from "@/server/env";

export const DEV_LOGIN_PROVIDER = "dev-login";

/**
 * Auth.js: Google sign-in, JWT sessions, no adapter tables.
 * Who may sign in is decided by the User table (see allowlist.ts). The session
 * only carries the email; role and active status are re-read from the database
 * on every request (session.ts), so removing a member takes effect at once.
 */
export const { handlers, auth, signIn, signOut } = NextAuth(() => {
  const env = getEnv();
  return {
    trustHost: true,
    session: { strategy: "jwt", maxAge: 60 * 60 * 24 * 14 },
    pages: { signIn: "/login", error: "/login" },
    providers: [
      Google,
      // Local development only: sign in as an allowlisted member without Google.
      // getEnv() forces devLogin to false when NODE_ENV=production.
      ...(env.devLogin
        ? [
            Credentials({
              id: DEV_LOGIN_PROVIDER,
              name: "Dev login",
              credentials: { email: { label: "Email", type: "email" } },
              async authorize(credentials) {
                const email = typeof credentials?.email === "string" ? credentials.email : null;
                const user = await findAllowedUser(prisma, email);
                return user ? { id: user.id, email: user.email, name: user.name } : null;
              },
            }),
          ]
        : []),
    ],
    callbacks: {
      async signIn({ account, profile, user }) {
        if (account?.provider === "google") {
          return isSignInAllowed(prisma, {
            email: profile?.email ?? user.email,
            emailVerified: profile?.email_verified === true,
          });
        }
        if (account?.provider === DEV_LOGIN_PROVIDER) return env.devLogin;
        return false;
      },
    },
  };
});
