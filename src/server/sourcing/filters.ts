/**
 * Search preset filters and how they map onto Apollo's two search endpoints.
 *
 * The "startup" filter uses what Apollo's Company Search actually offers
 * (docs/apollo-notes.md section 3.2): keyword tags, industries, locations and
 * funding amount / date ranges. Founded year is returned on each company but is
 * not a filter, so it is applied here after the search.
 */
import { z } from "zod";
import type { CompanySearchParams, PeopleSearchParams } from "@/server/apollo/client";
import type { ApolloOrganization } from "@/server/apollo/schemas";
import type { Rules } from "@/server/settings";

const list = z.array(z.string().trim().min(1).max(100)).max(50).default([]);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");

export const PresetFiltersSchema = z.object({
  /** Apollo organization keyword tags, e.g. "startup", "saas". Any match counts. */
  keywordTags: list,
  excludeKeywordTags: list,
  industries: list,
  /** Company HQ locations, e.g. "United States", "Virginia, US". */
  locations: list,
  /** Keep only companies founded in this year or later. Companies with no founded year are kept. */
  foundedYearMin: z.number().int().min(1900).max(2100).nullish(),
  /** Total funding raised, in USD. */
  totalFundingMin: z.number().int().min(0).nullish(),
  totalFundingMax: z.number().int().min(0).nullish(),
  /** Only companies whose latest funding round closed on or after this date. */
  latestFundingAfter: isoDate.nullish(),
  /** Extra job-title keywords for the people step, e.g. "operations". Optional. */
  personTitles: list,
});
export type PresetFilters = z.infer<typeof PresetFiltersSchema>;

/** Stored JSON -> filters. Unknown keys are dropped; a broken document becomes "no filters". */
export function parsePresetFilters(value: unknown): PresetFilters {
  const parsed = PresetFiltersSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : PresetFiltersSchema.parse({});
}

export function companySearchParams(
  filters: PresetFilters,
  bucket: "SMALL" | "LARGE",
  rules: Rules,
  paging: { page: number; per_page: number },
): CompanySearchParams {
  const range = rules.sizeBuckets[bucket];
  return {
    organization_num_employees_ranges: [`${range.min},${range.max}`],
    q_organization_keyword_tags: filters.keywordTags.length ? filters.keywordTags : undefined,
    q_not_organization_keyword_tags: filters.excludeKeywordTags.length ? filters.excludeKeywordTags : undefined,
    organization_industries: filters.industries.length ? filters.industries : undefined,
    organization_locations: filters.locations.length ? filters.locations : undefined,
    total_funding_range_min: filters.totalFundingMin ?? undefined,
    total_funding_range_max: filters.totalFundingMax ?? undefined,
    latest_funding_date_range_min: filters.latestFundingAfter ?? undefined,
    ...paging,
  };
}

/** The rule in one place: SMALL -> VP and above, LARGE -> Director and above (admin-configurable). */
export function peopleSearchParams(filters: PresetFilters, bucket: "SMALL" | "LARGE", rules: Rules, apolloOrgId: string, perPage: number): PeopleSearchParams {
  return {
    organization_ids: [apolloOrgId],
    person_seniorities: rules.seniorities[bucket],
    person_titles: filters.personTitles.length ? filters.personTitles : undefined,
    include_similar_titles: filters.personTitles.length ? true : undefined,
    page: 1,
    per_page: perPage,
  };
}

/** Post-filter Apollo cannot do for us. */
export function passesPostFilter(filters: PresetFilters, org: ApolloOrganization): boolean {
  if (filters.foundedYearMin && typeof org.founded_year === "number" && org.founded_year < filters.foundedYearMin) return false;
  return true;
}

/** One-line description for run history and audit entries. */
export function describeFilters(filters: PresetFilters): string {
  const parts: string[] = [];
  if (filters.keywordTags.length) parts.push(`tags: ${filters.keywordTags.join(", ")}`);
  if (filters.excludeKeywordTags.length) parts.push(`not: ${filters.excludeKeywordTags.join(", ")}`);
  if (filters.industries.length) parts.push(`industries: ${filters.industries.join(", ")}`);
  if (filters.locations.length) parts.push(`in ${filters.locations.join(", ")}`);
  if (filters.foundedYearMin) parts.push(`founded ${filters.foundedYearMin}+`);
  if (filters.totalFundingMin || filters.totalFundingMax) {
    parts.push(`funding ${filters.totalFundingMin ? `$${filters.totalFundingMin.toLocaleString("en-US")}` : "$0"} to ${filters.totalFundingMax ? `$${filters.totalFundingMax.toLocaleString("en-US")}` : "any"}`);
  }
  if (filters.latestFundingAfter) parts.push(`last round after ${filters.latestFundingAfter}`);
  if (filters.personTitles.length) parts.push(`titles: ${filters.personTitles.join(", ")}`);
  return parts.join(" · ") || "no extra filters";
}
