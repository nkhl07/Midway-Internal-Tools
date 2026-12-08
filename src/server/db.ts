import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, Prisma } from "@/generated/prisma/client";

const globalForPrisma = globalThis as unknown as { __prisma?: PrismaClient };

function create(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  // On Vercel every function instance has its own pool, and many instances can
  // be up at once. Keep each pool small and let idle connections go quickly so
  // together they stay well under Postgres' connection limit.
  const pool = process.env.VERCEL ? { max: 3, idleTimeoutMillis: 5_000 } : {};
  return new PrismaClient({ adapter: new PrismaPg({ connectionString, ...pool }) });
}

/**
 * One client per process (and per dev-server hot reload), created on first use
 * rather than on import, so `next build` works without a database URL.
 */
export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = (globalForPrisma.__prisma ??= create());
    const value: unknown = Reflect.get(client, prop, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});

/** The client type inside `prisma.$transaction(async (tx) => ...)`. */
export type Tx = Prisma.TransactionClient;
/** Either the root client or a transaction client. */
export type Db = PrismaClient | Tx;

export { Prisma };

/** True when the error is a unique-constraint violation (optionally on a given column). */
export function isUniqueViolation(err: unknown, column?: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") return false;
  if (!column) return true;
  return JSON.stringify(err.meta ?? {}).includes(column);
}
