/**
 * Normalization used by every uniqueness check. The database enforces the same
 * rules with CHECK constraints, so a writer that skips these functions fails loudly.
 */

/** trim + lowercase. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Lowercase, then strip the protocol, "www." and any path, query, port or trailing dot.
 * Returns null when nothing domain-like is left.
 */
export function normalizeDomain(input: string | null | undefined): string | null {
  if (!input) return null;
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // protocol
  d = d.split(/[/?#]/)[0] ?? ""; // path, query, fragment
  d = d.replace(/^.*@/, ""); // credentials or a pasted email address
  d = d.replace(/:\d+$/, ""); // port
  d = d.replace(/^www\./, "");
  d = d.replace(/\.+$/, "");
  if (!d || !d.includes(".") || /\s/.test(d) || d.includes(":")) return null;
  return d;
}

/** The normalized domain part of an email address, or null if it has none. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0) return null;
  return normalizeDomain(email.slice(at + 1));
}

/** Loose syntactic check; real validity comes from Apollo's email_status. */
export function looksLikeEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}
