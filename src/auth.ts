import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";
import { findAllowedUser, isSignInAllowed } from "@/server/auth/allowlist";
import { prisma } from "@/server/db";
import { getEnv } from "@/server/env";
import { log } from "@/server/log";

export const DEV_LOGIN_PROVIDER = "dev-login";

/**
 * Behind some hosts' proxies (Railway, for one), Next.js sees the request as
 * coming to its own internal address, and Auth.js would send that to Google as
 * the address to return to. Auth.js uses AUTH_URL instead when it is set; if
 * it isn't, take the public address the host provides. On Vercel nothing is
 * needed: the forwarded host header is the public address the visitor used.
 * Set AUTH_URL yourself when using a custom domain.
 */
function hostPublicUrl(): string | undefined {
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return undefined;
}
if (!process.env.AUTH_URL && !process.env.NEXTAUTH_URL) {
  const url = hostPublicUrl();
  if (url) process.env.AUTH_URL = url;
}

/** Drops spaces, line breaks and surrounding quotes picked up when pasting into a host's dashboard. */
function pasted(value: string | undefined): string | undefined {
  const v = value?.trim().replace(/^(["'])([\s\S]*)\1$/, "$2").trim();
  return v ? v : undefined;
}
const googleId = pasted(process.env.AUTH_GOOGLE_ID);
const googleSecret = pasted(process.env.AUTH_GOOGLE_SECRET);

// Say what looks wrong at start-up, without printing either value.
if (googleId && !googleId.endsWith(".apps.googleusercontent.com")) {
  log.warn("AUTH_GOOGLE_ID does not look like a Google OAuth client ID (they end in .apps.googleusercontent.com)");
}
if (googleSecret && !/^GOCSPX-\S+$/.test(googleSecret)) {
  log.warn("AUTH_GOOGLE_SECRET does not look like a Google OAuth client secret (they start with GOCSPX- and contain no spaces)", {
    length: googleSecret.length,
  });
}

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
      Google({ clientId: googleId, clientSecret: googleSecret }),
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
