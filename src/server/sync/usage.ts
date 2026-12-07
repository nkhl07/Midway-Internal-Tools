/** Apollo's own view of our API usage (per endpoint, per minute/hour/day) and credit balance, for the Admin page. */
import type { PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient } from "@/server/apollo/client";
import type { Prisma } from "@/server/db";

export const CREDITS_SETTING = "apolloCredits";

export type CreditSnapshot = {
  capturedAt: string;
  cycle: { start: string | null; end: string | null } | null;
  stats: Record<string, { limit: number | null; consumed: number | null; left: number | null }>;
};

/** Apollo keys endpoints as '["api/v1/contacts", "search"]'. Shown as "contacts/search". */
export function endpointLabel(key: string): string {
  try {
    const parts = JSON.parse(key) as unknown;
    if (Array.isArray(parts)) return parts.map((p) => String(p).replace(/^api\/v\d+\//, "")).join("/");
  } catch {
    // not JSON: use as is
  }
  return key;
}

export async function syncUsage({ prisma, apollo }: { prisma: PrismaClient; apollo: ApolloClient }, now: Date = new Date()): Promise<{ endpoints: number; creditsLeft: number | null }> {
  const usage = await apollo.getApiUsageStats();
  let endpoints = 0;
  for (const [key, windows] of Object.entries(usage)) {
    const json = (v: unknown) => (v === null || v === undefined ? undefined : (v as Prisma.InputJsonValue));
    const data = { minute: json(windows.minute), hour: json(windows.hour), day: json(windows.day), capturedAt: now };
    const endpoint = endpointLabel(key);
    await prisma.apiUsageSnapshot.upsert({ where: { endpoint }, create: { endpoint, ...data }, update: data });
    endpoints += 1;
  }

  const credits = await apollo.getCreditUsageStats();
  const stats: CreditSnapshot["stats"] = {};
  for (const [type, w] of Object.entries(credits.credit_usage_stats ?? {})) {
    stats[type] = { limit: w.limit ?? null, consumed: w.consumed ?? null, left: w.left_over ?? null };
  }
  const snapshot: CreditSnapshot = {
    capturedAt: now.toISOString(),
    cycle: credits.current_credit_cycle ? { start: credits.current_credit_cycle.start_date ?? null, end: credits.current_credit_cycle.end_date ?? null } : null,
    stats,
  };
  await prisma.appSetting.upsert({
    where: { key: CREDITS_SETTING },
    create: { key: CREDITS_SETTING, value: snapshot as unknown as Prisma.InputJsonValue },
    update: { value: snapshot as unknown as Prisma.InputJsonValue },
  });
  return { endpoints, creditsLeft: leadCreditsLeft(snapshot) };
}

/** Credits left for revealing emails, as Apollo last reported it. */
export function leadCreditsLeft(snapshot: CreditSnapshot | null): number | null {
  if (!snapshot) return null;
  const lead = snapshot.stats.lead_credit ?? Object.values(snapshot.stats)[0];
  return lead?.left ?? null;
}

export async function getCreditSnapshot(prisma: PrismaClient): Promise<CreditSnapshot | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: CREDITS_SETTING } });
  return (row?.value as CreditSnapshot | undefined) ?? null;
}
