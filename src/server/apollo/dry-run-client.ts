/**
 * DRY_RUN wrapper: reads go to the wrapped client; the three calls that change
 * state at Apollo (create contacts, enroll, stop) are logged and answered with a
 * synthetic success, so the rest of the workflow can be exercised safely.
 */
import { createHash } from "node:crypto";
import { log } from "@/server/log";
import type { AddToSequenceInput, ApolloClient, BulkCreateContactsInput, RemoveOrStopInput } from "./client";
import type { AddToSequenceResponse, BulkCreateContactsResponse, RemoveOrStopResponse } from "./schemas";

export const DRY_RUN_ID_PREFIX = "dryrun-";

export function dryRunContactId(email: string): string {
  return DRY_RUN_ID_PREFIX + createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 18);
}

export function wrapDryRun(inner: ApolloClient): ApolloClient {
  const writes = {
    kind: "dry-run" as const,

    async bulkCreateContacts(input: BulkCreateContactsInput): Promise<BulkCreateContactsResponse> {
      log.info("apollo.dry_run", {
        endpoint: "contacts/bulk_create",
        wouldCreate: input.contacts.length,
        run_dedupe: input.run_dedupe,
        owner_id: input.owner_id,
      });
      return {
        created_contacts: input.contacts.map((c) => ({
          id: dryRunContactId(c.email),
          first_name: c.first_name,
          last_name: c.last_name,
          email: c.email,
          title: c.title,
          organization_name: c.organization_name,
          owner_id: input.owner_id,
        })),
        existing_contacts: [],
      };
    },

    async addContactsToSequence(input: AddToSequenceInput): Promise<AddToSequenceResponse> {
      log.info("apollo.dry_run", {
        endpoint: "emailer_campaigns/add_contact_ids",
        sequence_id: input.sequence_id,
        wouldEnroll: input.contact_ids.length,
        mailbox: input.send_email_from_email_account_id,
      });
      return {
        contacts: input.contact_ids.map((id) => ({ id })),
        skipped_contact_ids: {},
        skipped_contact_details: {},
        emailer_campaign: { id: input.sequence_id },
      };
    },

    async removeOrStopContacts(input: RemoveOrStopInput): Promise<RemoveOrStopResponse> {
      log.info("apollo.dry_run", {
        endpoint: "emailer_campaigns/remove_or_stop_contact_ids",
        mode: input.mode,
        wouldStop: input.contact_ids.length,
      });
      return { contacts: input.contact_ids.map((id) => ({ id })), num_contacts: input.contact_ids.length, summary: "OK (dry run)" };
    },
  };

  // Everything not overridden above is forwarded to the wrapped client.
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop in writes) return writes[prop as keyof typeof writes];
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}
