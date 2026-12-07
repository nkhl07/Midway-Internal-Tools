import { getEnv } from "@/server/env";
import { log } from "@/server/log";
import type { ApolloClient } from "./client";
import { wrapDryRun } from "./dry-run-client";
import { MockApolloClient } from "./mock-client";

let instance: ApolloClient | undefined;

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
  // The live HTTP client is added in build step 4 (sourcing and enrichment).
  const live = createLiveClient();
  instance = env.dryRun ? wrapDryRun(live) : live;
  log.info("apollo.client", { mode: "live", dryRun: env.dryRun, plan: env.apolloPlan });
  return instance;
}

function createLiveClient(): ApolloClient {
  throw new Error("The live Apollo client is not built yet (step 4). Set APOLLO_MODE=mock.");
}

/** Tests inject their own client (usually a MockApolloClient with a fixed clock). */
export function setApolloClientForTests(client: ApolloClient | undefined): void {
  instance = client;
}

export type { ApolloClient } from "./client";
export { MockApolloClient } from "./mock-client";
