import { getEnv } from "@/server/env";
import { log } from "@/server/log";
import type { ApolloClient } from "./client";
import { wrapDryRun } from "./dry-run-client";
import { HttpApolloClient } from "./http-client";
import { MockApolloClient } from "./mock-client";
import type { EndpointUsage } from "./rate-limiter";

let instance: ApolloClient | undefined;
let liveInstance: HttpApolloClient | undefined;

/**
 * The process-wide Apollo client. Only the worker calls this: the web process
 * never talks to Apollo, so the API key and the rate limiter live in one place.
 *
 *   APOLLO_MODE=mock          -> fixture-backed fake (DRY_RUN is irrelevant: nothing leaves the machine)
 *   APOLLO_MODE=live          -> real API
 *   APOLLO_MODE=live, DRY_RUN -> real reads; contact creation, enrollment and stop are logged only
 */
export function getApolloClient(): ApolloClient {
  if (instance) return instance;
  const env = getEnv();
  if (env.apolloMode === "mock") {
    instance = new MockApolloClient({
      stateFile: env.mockApolloStateFile ?? (env.nodeEnv === "development" ? ".data/mock-apollo.json" : undefined),
    });
    log.info("apollo.client", { mode: "mock" });
    return instance;
  }
  if (!env.apolloApiKey) throw new Error("APOLLO_MODE=live requires APOLLO_API_KEY on the worker");
  const live = new HttpApolloClient({ apiKey: env.apolloApiKey, plan: env.apolloPlan });
  liveInstance = live;
  instance = env.dryRun ? wrapDryRun(live) : live;
  log.info("apollo.client", { mode: "live", dryRun: env.dryRun, plan: env.apolloPlan });
  return instance;
}

/** Rate-limit counters of the live client, for the admin "API usage" page. Empty in mock mode. */
export function getLocalRateLimitUsage(): EndpointUsage[] {
  return liveInstance?.limiter.usage() ?? [];
}

/** Tests inject their own client (usually a MockApolloClient with a fixed clock). */
export function setApolloClientForTests(client: ApolloClient | undefined): void {
  instance = client;
}

export type { ApolloClient } from "./client";
export { MockApolloClient } from "./mock-client";
