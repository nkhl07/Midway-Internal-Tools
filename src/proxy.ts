import { NextResponse, type NextRequest } from "next/server";

/**
 * Optimistic gate only: visitors without a session cookie are sent to /login
 * before any page renders. The real check (valid session, member still active,
 * role) runs on the server for every page and action in server/auth/session.ts.
 */
const PUBLIC_PREFIXES = ["/login", "/api/auth", "/api/health"];
const SESSION_COOKIES = ["authjs.session-token", "__Secure-authjs.session-token"];

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return NextResponse.next();
  }
  const hasSession = SESSION_COOKIES.some((name) => request.cookies.has(name));
  if (!hasSession) return NextResponse.redirect(new URL("/login", request.url));
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
