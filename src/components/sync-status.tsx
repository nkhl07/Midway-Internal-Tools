import { ActionButton } from "@/components/action-button";
import { AutoRefresh } from "@/components/auto-refresh";
import { syncNowAction } from "@/app/(app)/sync-actions";
import { formatDateTime, timeAgo } from "@/lib/format";
import type { SyncStatus as Status } from "@/server/sync/status";

/** Sidebar block: when Apollo was last synced, and a button to sync now. */
export function SyncStatus({ status }: { status: Status }) {
  const failed = status.lastError !== null;
  return (
    <div className="flex flex-col gap-1.5 px-2.5">
      <AutoRefresh active={status.syncing} intervalMs={2500} />
      <p className="text-xs text-muted-foreground" title={status.lastRunAt ? formatDateTime(status.lastRunAt) : undefined}>
        {status.syncing ? "Syncing with Apollo…" : status.lastSuccessAt ? `Apollo synced ${timeAgo(status.lastSuccessAt)}` : "Not synced with Apollo yet"}
      </p>
      {failed && !status.syncing ? <p className="text-xs text-destructive">The last sync had errors. An admin can see them under Admin.</p> : null}
      <ActionButton action={syncNowAction} variant="outline" size="sm" className="w-full" disabled={status.syncing} pendingLabel="Starting…">
        Sync now
      </ActionButton>
    </div>
  );
}
