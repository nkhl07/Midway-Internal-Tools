/**
 * Per-endpoint throttle for the Apollo API.
 *
 * Apollo limits each endpoint per team in three fixed windows at once (minute,
 * hour, day). We keep one bucket per endpoint with a counter per window, seeded
 * from the plan table in docs/apollo-notes.md and corrected after every response
 * from Apollo's x-*-requests-left headers, which are the real authority.
 *
 * One limiter per process, and exactly one worker process: see docs/architecture.md.
 */

export type ApolloPlan = "free" | "basic" | "professional" | "organization";
export type EndpointCategory = "general" | "search" | "enrichment" | "report";
export type WindowName = "minute" | "hour" | "day";

type Limits = Record<WindowName, number | null>; // null = no limit in that window

const WINDOW_MS: Record<WindowName, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
const WINDOWS: WindowName[] = ["minute", "hour", "day"];

const FREE: Limits = { minute: 50, hour: 200, day: 600 };
const PLAN_LIMITS: Record<ApolloPlan, Record<EndpointCategory, Limits>> = {
  free: { general: FREE, search: FREE, enrichment: { minute: 20, hour: 100, day: 600 }, report: { minute: 5, hour: 5, day: 120 } },
  basic: {
    general: { minute: 200, hour: 400, day: 2000 },
    search: { minute: 200, hour: 6000, day: 50_000 },
    enrichment: { minute: 1000, hour: null, day: null },
    report: { minute: 5, hour: 5, day: 120 },
  },
  professional: {
    general: { minute: 200, hour: 400, day: 2000 },
    search: { minute: 200, hour: 6000, day: 50_000 },
    enrichment: { minute: 1000, hour: null, day: null },
    report: { minute: 5, hour: 5, day: 120 },
  },
  organization: {
    general: { minute: 200, hour: 600, day: 6000 },
    search: { minute: 200, hour: 6000, day: 50_000 },
    enrichment: { minute: 1000, hour: null, day: null },
    report: { minute: 5, hour: 5, day: 120 },
  },
};

type WindowState = { limit: number | null; used: number; resetAt: number };
type Bucket = {
  category: EndpointCategory;
  windows: Record<WindowName, WindowState>;
  blockedUntil: number;
  calls: number;
  rateLimited: number;
  last429At: number | null;
};

export type EndpointUsage = {
  endpoint: string;
  category: EndpointCategory;
  calls: number;
  rateLimited: number;
  last429At: string | null;
  windows: Record<WindowName, { limit: number | null; used: number; left: number | null; resetsInMs: number }>;
};

export class RateLimitWaitError extends Error {
  constructor(public readonly endpoint: string, public readonly waitMs: number, public readonly window: WindowName | "backoff") {
    super(`Apollo ${endpoint}: local rate limit reached (${window}); next slot in ${Math.ceil(waitMs / 1000)}s`);
    this.name = "RateLimitWaitError";
  }
}

export type RateLimiterOptions = {
  plan: ApolloPlan;
  /** Use only this share of each limit, leaving room for members working in the Apollo UI. */
  headroom?: number;
  /** Longest a single acquire() may sleep before giving up with RateLimitWaitError. */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export class ApolloRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly plan: ApolloPlan;
  private readonly headroom: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Serializes acquire() per endpoint so concurrent callers can't both take the last slot. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(opts: RateLimiterOptions) {
    this.plan = opts.plan;
    this.headroom = opts.headroom ?? 0.9;
    this.maxWaitMs = opts.maxWaitMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private bucket(endpoint: string, category: EndpointCategory): Bucket {
    let b = this.buckets.get(endpoint);
    if (!b) {
      const limits = PLAN_LIMITS[this.plan][category];
      const t = this.now();
      b = {
        category,
        blockedUntil: 0,
        calls: 0,
        rateLimited: 0,
        last429At: null,
        windows: {
          minute: { limit: limits.minute, used: 0, resetAt: t + WINDOW_MS.minute },
          hour: { limit: limits.hour, used: 0, resetAt: t + WINDOW_MS.hour },
          day: { limit: limits.day, used: 0, resetAt: t + WINDOW_MS.day },
        },
      };
      this.buckets.set(endpoint, b);
    }
    return b;
  }

  private roll(b: Bucket): void {
    const t = this.now();
    for (const w of WINDOWS) {
      const s = b.windows[w];
      if (t >= s.resetAt) {
        s.used = 0;
        s.resetAt = t + WINDOW_MS[w];
      }
    }
  }

  private allowance(limit: number): number {
    return Math.max(1, Math.floor(limit * this.headroom));
  }

  /** How long until a call is allowed, and which window is in the way. 0 = now. */
  private waitFor(b: Bucket): { ms: number; window: WindowName | "backoff" } {
    this.roll(b);
    const t = this.now();
    let ms = Math.max(0, b.blockedUntil - t);
    let window: WindowName | "backoff" = "backoff";
    for (const w of WINDOWS) {
      const s = b.windows[w];
      if (s.limit !== null && s.used >= this.allowance(s.limit)) {
        const wait = s.resetAt - t;
        if (wait > ms) {
          ms = wait;
          window = w;
        }
      }
    }
    return { ms, window };
  }

  /** Wait for a slot on this endpoint, then take it. */
  async acquire(endpoint: string, category: EndpointCategory): Promise<void> {
    const prev = this.queues.get(endpoint) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.queues.set(endpoint, prev.then(() => mine));
    await prev;
    try {
      const b = this.bucket(endpoint, category);
      for (;;) {
        const { ms, window } = this.waitFor(b);
        if (ms <= 0) break;
        if (ms > this.maxWaitMs) throw new RateLimitWaitError(endpoint, ms, window);
        await this.sleep(ms);
      }
      for (const w of WINDOWS) b.windows[w].used += 1;
      b.calls += 1;
    } finally {
      release();
    }
  }

  /** Correct our counters from Apollo's response headers. */
  observe(endpoint: string, category: EndpointCategory, headers: { get(name: string): string | null }): void {
    const b = this.bucket(endpoint, category);
    this.roll(b);
    const names: Record<WindowName, { limit: string; left: string }> = {
      minute: { limit: "x-rate-limit-minute", left: "x-minute-requests-left" },
      hour: { limit: "x-rate-limit-hourly", left: "x-hourly-requests-left" },
      day: { limit: "x-rate-limit-24-hour", left: "x-24-hour-requests-left" },
    };
    for (const w of WINDOWS) {
      const limit = Number(headers.get(names[w].limit));
      const left = Number(headers.get(names[w].left));
      const s = b.windows[w];
      if (headers.get(names[w].limit) !== null && Number.isFinite(limit) && limit > 0) s.limit = limit;
      if (headers.get(names[w].left) !== null && Number.isFinite(left) && s.limit !== null) {
        // Other users of the team (and the Apollo UI) spend from the same allowance.
        s.used = Math.max(s.used, s.limit - left);
      }
    }
  }

  /** A 429 came back: hold this endpoint for retryAfter seconds (or the given fallback). */
  penalize(endpoint: string, category: EndpointCategory, waitMs: number): void {
    const b = this.bucket(endpoint, category);
    b.blockedUntil = Math.max(b.blockedUntil, this.now() + waitMs);
    b.rateLimited += 1;
    b.last429At = this.now();
  }

  usage(): EndpointUsage[] {
    const t = this.now();
    return [...this.buckets.entries()].map(([endpoint, b]) => {
      this.roll(b);
      const windows = {} as EndpointUsage["windows"];
      for (const w of WINDOWS) {
        const s = b.windows[w];
        windows[w] = { limit: s.limit, used: s.used, left: s.limit === null ? null : Math.max(0, s.limit - s.used), resetsInMs: Math.max(0, s.resetAt - t) };
      }
      return { endpoint, category: b.category, calls: b.calls, rateLimited: b.rateLimited, last429At: b.last429At ? new Date(b.last429At).toISOString() : null, windows };
    });
  }
}
