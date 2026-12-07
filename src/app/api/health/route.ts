import { prisma } from "@/server/db";

// Asked by the hosting platform before it sends traffic to a new deploy.
export const dynamic = "force-dynamic";

/** 200 when the web process can reach Postgres, 503 otherwise. Says nothing else. */
export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}
