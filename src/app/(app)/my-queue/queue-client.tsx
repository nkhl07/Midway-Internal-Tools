"use client";

import { useActionState, useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ExportCsvButton } from "@/components/export-csv-button";
import { NativeSelect } from "@/components/native-select";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatNumber, plural } from "@/lib/format";
import { claimAction, enrollAction, releaseClaimsAction } from "./actions";

export type SequenceOption = { id: string; name: string; steps: number | null; optOutMissing: boolean };
export type MailboxOption = { id: string; email: string; cap: number; used: number };

export function ClaimForm({ sequences, mailboxes, pool }: { sequences: SequenceOption[]; mailboxes: MailboxOption[]; pool: { SMALL: number; LARGE: number; total: number } }) {
  const [state, action, pending] = useActionState(claimAction, null);
  const [sequenceId, setSequenceId] = useState(sequences[0]?.id ?? "");
  const [mailboxId, setMailboxId] = useState(mailboxes[0]?.id ?? "");
  useEffect(() => {
    if (!state) return;
    if (state.ok) toast.success(state.message ?? "Claimed.");
    else toast.error(state.message);
  }, [state]);

  const mailbox = mailboxes.find((m) => m.id === mailboxId);
  const sequence = sequences.find((s) => s.id === sequenceId);
  const left = mailbox ? Math.max(0, mailbox.cap - mailbox.used) : 0;

  return (
    <form action={action} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-56 flex-1 flex-col gap-1.5">
          <Label htmlFor="sequenceId">Sequence</Label>
          <NativeSelect id="sequenceId" name="sequenceId" value={sequenceId} onChange={(e) => setSequenceId(e.target.value)}>
            {sequences.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.steps ? ` (${plural(s.steps, "step")})` : ""}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="flex min-w-56 flex-1 flex-col gap-1.5">
          <Label htmlFor="mailboxId">Send from</Label>
          <NativeSelect id="mailboxId" name="mailboxId" value={mailboxId} onChange={(e) => setMailboxId(e.target.value)}>
            {mailboxes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.email} ({m.used} of {m.cap} used today)
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="flex w-40 flex-col gap-1.5">
          <Label htmlFor="sizeBucket">Company size</Label>
          <NativeSelect id="sizeBucket" name="sizeBucket" defaultValue="ANY">
            <option value="ANY">Any</option>
            <option value="SMALL">Smaller startups</option>
            <option value="LARGE">Larger startups</option>
          </NativeSelect>
        </div>
        <div className="flex w-28 flex-col gap-1.5">
          <Label htmlFor="count">How many</Label>
          <Input id="count" name="count" type="number" min={1} max={200} defaultValue={Math.max(1, Math.min(10, left || 10))} required />
        </div>
        <Button type="submit" disabled={pending || left === 0 || pool.total === 0}>
          {pending ? "Claiming…" : "Claim prospects"}
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        {formatNumber(pool.total)} ready in the pool ({formatNumber(pool.SMALL)} at smaller startups, {formatNumber(pool.LARGE)} at larger).{" "}
        {mailbox ? (left === 0 ? `${mailbox.email} has reached today's cap of ${mailbox.cap} new contacts.` : `${mailbox.email} can take ${left} more new ${left === 1 ? "contact" : "contacts"} today.`) : ""}
      </p>
      {sequence?.optOutMissing ? (
        <p className="text-sm text-destructive">The emails synced from this sequence have no opt-out line. Add one in Apollo before enrolling anyone.</p>
      ) : null}
    </form>
  );
}

export type ClaimedRow = {
  id: string;
  name: string;
  title: string | null;
  company: string | null;
  size: string | null;
  email: string | null;
  sequence: string | null;
  mailbox: string | null;
  claimedAt: string | null;
  enrolling: boolean;
};

export function ClaimedTable({ rows, mode }: { rows: ClaimedRow[]; mode: "live" | "dry-run" | "mock" }) {
  // Track what was unticked, so prospects claimed later arrive ticked.
  const [off, setOff] = useState<Set<string>>(new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, start] = useTransition();
  const selectable = rows.filter((r) => !r.enrolling);
  const selected = selectable.filter((r) => !off.has(r.id));
  const allOn = selectable.length > 0 && selected.length === selectable.length;
  const toggle = (id: string, on: boolean) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (on) next.delete(id);
      else next.add(id);
      return next;
    });
  const groups = new Map<string, number>();
  for (const r of selected) {
    const key = `${r.sequence ?? "No sequence"}, from ${r.mailbox ?? "no mailbox"}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const run = (fn: () => Promise<{ ok: boolean; message?: string }>, done?: () => void) =>
    start(async () => {
      const r = await fn();
      if (r.ok) toast.success(r.message ?? "Done.");
      else toast.error(r.message ?? "Something went wrong.");
      done?.();
    });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {selected.length} of {rows.length} selected
        </p>
        <div className="flex gap-2">
          <ExportCsvButton
            filename="my-claimed-prospects.csv"
            headers={["Name", "Title", "Company", "Company size", "Email", "Sequence", "Mailbox", "Claimed at"]}
            rows={rows.map((r) => [r.name, r.title, r.company, r.size, r.email, r.sequence, r.mailbox, r.claimedAt])}
          />
          <Button
            variant="outline"
            size="sm"
            disabled={pending || selected.length === 0}
            onClick={() => {
              if (!window.confirm(`Release ${plural(selected.length, "prospect")} back to the pool? Other senders can then claim them.`)) return;
              run(() => releaseClaimsAction(selected.map((r) => r.id)));
            }}
          >
            Release selected
          </Button>
          <Button size="sm" disabled={pending || selected.length === 0} onClick={() => setConfirmOpen(true)}>
            Enroll {selected.length > 0 ? selected.length : ""} selected
          </Button>
        </div>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-8">
              <Checkbox
                aria-label="Select all"
                checked={allOn}
                onCheckedChange={(v) => setOff(v === true ? new Set() : new Set(selectable.map((r) => r.id)))}
              />
            </TableHead>
            <TableHead>Prospect</TableHead>
            <TableHead>Company</TableHead>
            <TableHead>Email</TableHead>
            <TableHead>Sequence</TableHead>
            <TableHead>Send from</TableHead>
            <TableHead>Claimed</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.id} className={r.enrolling ? "opacity-60" : undefined}>
              <TableCell>
                <Checkbox aria-label={`Select ${r.name}`} disabled={r.enrolling} checked={!r.enrolling && !off.has(r.id)} onCheckedChange={(v) => toggle(r.id, v === true)} />
              </TableCell>
              <TableCell>
                <Link href={`/prospects/${r.id}`} className="font-medium hover:underline">
                  {r.name}
                </Link>
                <div className="text-xs text-muted-foreground">{r.title ?? ""}</div>
              </TableCell>
              <TableCell>
                {r.company ?? ""}
                <div className="text-xs text-muted-foreground">{r.size ?? ""}</div>
              </TableCell>
              <TableCell className="text-sm">{r.email ?? ""}</TableCell>
              <TableCell className="text-sm">{r.sequence ?? ""}</TableCell>
              <TableCell className="text-sm">{r.mailbox ?? ""}</TableCell>
              <TableCell className="text-sm text-muted-foreground">{r.enrolling ? "Enrolling…" : formatDateTime(r.claimedAt)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Enroll {plural(selected.length, "prospect")}?</DialogTitle>
            <DialogDescription>
              Each person is checked again against the suppression list, existing enrollments, company rules and your mailbox cap. Anyone who fails a check is skipped and listed with the reason.
            </DialogDescription>
          </DialogHeader>
          <ul className="flex flex-col gap-1 rounded-lg bg-muted px-3 py-2 text-sm">
            {[...groups.entries()].map(([key, n]) => (
              <li key={key}>
                <span className="font-medium">{n}</span> into {key}
              </li>
            ))}
          </ul>
          <p className="text-sm text-muted-foreground">
            {mode === "dry-run"
              ? "Dry run is on: enrollments are recorded here, but nothing is sent to Apollo and no email goes out."
              : mode === "mock"
                ? "Mock mode: Apollo is simulated, so no real email goes out."
                : "Apollo starts sending the first step according to the sequence schedule. Enrolling cannot be undone, only stopped."}
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={pending}>
              Cancel
            </Button>
            <Button disabled={pending || selected.length === 0} onClick={() => run(() => enrollAction(selected.map((r) => r.id)), () => setConfirmOpen(false))}>
              {pending ? "Starting…" : mode === "dry-run" ? "Enroll (dry run)" : "Enroll"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
