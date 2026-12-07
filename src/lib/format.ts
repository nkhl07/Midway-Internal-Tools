/** Display formatting shared by server and client components. Fixed locale and time zone so both render the same text. */
const TZ = "America/New_York";

const dateTime = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dateOnly = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" });

export function formatDateTime(d: Date | string | null | undefined): string {
  if (!d) return "";
  return dateTime.format(typeof d === "string" ? new Date(d) : d);
}

export function formatDate(d: Date | string | null | undefined): string {
  if (!d) return "";
  return dateOnly.format(typeof d === "string" ? new Date(d) : d);
}

export function formatNumber(n: number | null | undefined): string {
  return n === null || n === undefined ? "" : n.toLocaleString("en-US");
}

export function formatPercent(part: number, whole: number, digits = 0): string {
  if (!whole) return "–";
  return `${((part / whole) * 100).toFixed(digits)}%`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatNumber(n)} ${n === 1 ? one : many}`;
}

/** "3 min ago", "2 h ago", "5 d ago". */
export function timeAgo(d: Date | string | null | undefined, now: Date = new Date()): string {
  if (!d) return "never";
  const then = typeof d === "string" ? new Date(d) : d;
  const s = Math.max(0, Math.round((now.getTime() - then.getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}
