import { prisma } from "@/server/db";
import { log } from "@/server/log";

// Asked by the hosting platform before it sends traffic to a new deploy.
export const dynamic = "force-dynamic";

/** Drops the user and password from any connection string inside a message. */
function stripCredentials(s: string): string {
  return s.replace(/(postgres(?:ql)?:\/\/)[^@\s/]*@/gi, "$1***@");
}

/** Where DATABASE_URL points, without its credentials, so the log says which database was tried. */
function databaseTarget(): string {
  const raw = process.env.DATABASE_URL;
  if (!raw) return "(DATABASE_URL not set)";
  try {
    const u = new URL(raw);
    return `${u.hostname}:${u.port || "5432"}${u.pathname}${u.search}`;
  } catch {
    return "(DATABASE_URL is not a valid URL)";
  }
}

function describe(err: unknown): Record<string, unknown> {
  const e = err as { name?: unknown; code?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } };
  return {
    name: typeof e?.name === "string" ? e.name : undefined,
    code: e?.code ?? e?.cause?.code,
    message: stripCredentials(String(e?.message ?? err)).slice(0, 500),
    cause: e?.cause?.message ? stripCredentials(String(e.cause.message)).slice(0, 300) : undefined,
  };
}

/** 200 when the web process can reach Postgres, 503 otherwise. The response says nothing else; the reason goes to the log. */
export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return Response.json({ ok: true });
  } catch (err) {
    log.error("health check: database unreachable", { target: databaseTarget(), ...describe(err) });
    return Response.json({ ok: false }, { status: 503 });
  }
}
