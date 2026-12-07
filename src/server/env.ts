import { z } from "zod";

const boolString = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  APOLLO_MODE: z.enum(["mock", "live"]).optional(),
  APOLLO_API_KEY: z.string().optional(),
  APOLLO_PLAN: z.enum(["free", "basic", "professional", "organization"]).default("basic"),
  DRY_RUN: boolString.optional(),
  CAP_TIMEZONE: z.string().default("America/New_York"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  AUTH_DEV_LOGIN: boolString.optional(),
  SEED_ADMIN_EMAIL: z.string().optional(),
  MOCK_APOLLO_STATE_FILE: z.string().optional(),
});

export type AppEnv = {
  nodeEnv: "development" | "test" | "production";
  databaseUrl: string;
  /** mock = fixture-backed fake; live = real Apollo API. Without APOLLO_MODE: live if a key is set, else mock. */
  apolloMode: "mock" | "live";
  apolloApiKey: string | undefined;
  apolloPlan: "free" | "basic" | "professional" | "organization";
  /** When true, Apollo calls that create contacts, enroll or stop are logged instead of sent. */
  dryRun: boolean;
  capTimezone: string;
  logLevel: "debug" | "info" | "warn" | "error";
  /** Passwordless sign-in as any allowlisted member. Never on in production. */
  devLogin: boolean;
  seedAdminEmail: string | undefined;
  mockApolloStateFile: string | undefined;
};

let cached: AppEnv | undefined;

/** Parsed lazily so that `next build` and `prisma generate` work without runtime env. */
export function getEnv(): AppEnv {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${problems}`);
  }
  const e = parsed.data;
  const apiKey = e.APOLLO_API_KEY?.trim() || undefined;
  const apolloMode = e.APOLLO_MODE ?? (apiKey ? "live" : "mock");
  // The key is only required by the process that talks to Apollo (the worker;
  // see apollo/index.ts), so the web process can run without ever holding it.
  cached = {
    nodeEnv: e.NODE_ENV,
    databaseUrl: e.DATABASE_URL,
    apolloMode,
    apolloApiKey: apiKey,
    apolloPlan: e.APOLLO_PLAN,
    dryRun: e.DRY_RUN ?? e.NODE_ENV !== "production",
    capTimezone: e.CAP_TIMEZONE,
    logLevel: e.LOG_LEVEL,
    devLogin: e.NODE_ENV !== "production" && (e.AUTH_DEV_LOGIN ?? false),
    seedAdminEmail: e.SEED_ADMIN_EMAIL?.trim().toLowerCase() || undefined,
    mockApolloStateFile: e.MOCK_APOLLO_STATE_FILE,
  };
  return cached;
}

/**
 * What happens when the app asks Apollo to create a contact or enroll someone:
 * mock = simulated, dry-run = logged only, live = really sent.
 */
export function apolloRunMode(env: AppEnv = getEnv()): "mock" | "dry-run" | "live" {
  if (env.apolloMode === "mock") return "mock";
  return env.dryRun ? "dry-run" : "live";
}

/** Test helper. */
export function resetEnvCache(): void {
  cached = undefined;
}
