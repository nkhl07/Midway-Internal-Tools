"use client";

import { useActionState, useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import { NativeSelect } from "@/components/native-select";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ActionResult } from "@/lib/action-result";
import { formatNumber, plural } from "@/lib/format";
import { enrichRunAction, previewSearchAction, savePresetAction } from "./actions";

export type PresetOption = { id: string; name: string; summary: string };

function useToastOnResult(state: ActionResult | null, onOk?: () => void) {
  useEffect(() => {
    if (!state) return;
    if (state.ok) {
      if (state.message) toast.success(state.message);
      onOk?.();
    } else toast.error(state.message);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- react to each new result object only
  }, [state]);
}

export function NewSearchForm({ presets }: { presets: PresetOption[] }) {
  const [state, action, pending] = useActionState(previewSearchAction, null);
  const [presetId, setPresetId] = useState(presets[0]?.id ?? "");
  useToastOnResult(state);
  const selected = presets.find((p) => p.id === presetId);

  if (presets.length === 0) {
    return <p className="text-sm text-muted-foreground">No presets yet. Save one below to start searching.</p>;
  }
  return (
    <form action={action} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-64 flex-1 flex-col gap-1.5">
          <Label htmlFor="presetId">Preset</Label>
          <NativeSelect id="presetId" name="presetId" value={presetId} onChange={(e) => setPresetId(e.target.value)}>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="flex w-36 flex-col gap-1.5">
          <Label htmlFor="targetCount">New prospects wanted</Label>
          <Input id="targetCount" name="targetCount" type="number" min={1} max={5000} defaultValue={100} required />
        </div>
        <Button type="submit" disabled={pending}>
          {pending ? "Starting…" : "Preview count"}
        </Button>
      </div>
      {selected ? <p className="text-sm text-muted-foreground">{selected.summary}</p> : null}
      <p className="text-xs text-muted-foreground">The preview counts matching companies (1 Apollo credit). Nothing is saved until you run the search.</p>
    </form>
  );
}

export function EnrichDialog({ runId, available, creditsLeft }: { runId: string; available: number; creditsLeft: number | null }) {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(available);
  const [pending, start] = useTransition();
  const valid = Number.isInteger(count) && count >= 1 && count <= available;

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setCount(available);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm">Enrich {formatNumber(available)}</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reveal business emails</DialogTitle>
          <DialogDescription>
            Apollo charges 1 credit for each person it finds an email for, and nothing when it finds none. Each person is only ever enriched once.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`count-${runId}`}>How many prospects</Label>
          <Input id={`count-${runId}`} type="number" min={1} max={available} value={Number.isNaN(count) ? "" : count} onChange={(e) => setCount(e.target.valueAsNumber)} />
          <p className="text-xs text-muted-foreground">{formatNumber(available)} in this search have not been enriched.</p>
        </div>
        <div className="rounded-lg bg-muted px-3 py-2 text-sm">
          <p>
            Estimated cost: <span className="font-medium">up to {valid ? plural(count, "credit") : "–"}</span>
          </p>
          {creditsLeft !== null ? <p className="text-muted-foreground">Apollo reports {formatNumber(creditsLeft)} credits left this cycle.</p> : null}
          <p className="text-muted-foreground">Business emails only. Personal emails and phone numbers are never requested.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
            Cancel
          </Button>
          <Button
            disabled={!valid || pending}
            onClick={() =>
              start(async () => {
                const r = await enrichRunAction(runId, count);
                if (r.ok) {
                  toast.success(r.message ?? "Enrichment started.");
                  setOpen(false);
                } else toast.error(r.message);
              })
            }
          >
            {pending ? "Starting…" : valid ? `Spend up to ${plural(count, "credit")}` : "Enrich"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function NewPresetDialog({ smallRule, largeRule }: { smallRule: string; largeRule: string }) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(savePresetAction, null);
  const [bucket, setBucket] = useState<"SMALL" | "LARGE">("SMALL");
  useToastOnResult(state, () => setOpen(false));

  const field = (name: string, label: string, placeholder: string, hint?: string) => (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} placeholder={placeholder} />
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          New preset
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New search preset</DialogTitle>
          <DialogDescription>Company size decides who we contact. Everything else narrows which companies count as startups.</DialogDescription>
        </DialogHeader>
        <form action={action} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="name">Name</Label>
            <Input id="name" name="name" placeholder="Seed-stage fintech, US" required minLength={3} maxLength={80} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="sizeBucket">Company size</Label>
            <NativeSelect id="sizeBucket" name="sizeBucket" value={bucket} onChange={(e) => setBucket(e.target.value as "SMALL" | "LARGE")}>
              <option value="SMALL">Smaller startups</option>
              <option value="LARGE">Larger startups</option>
            </NativeSelect>
            <p className="text-xs text-muted-foreground">{bucket === "SMALL" ? smallRule : largeRule}</p>
          </div>
          {field("keywordTags", "Keyword tags", "startup, saas", "Comma-separated. A company matches if it has any of them.")}
          {field("excludeKeywordTags", "Exclude tags", "agency, consulting")}
          {field("industries", "Industries", "financial services, computer software")}
          {field("locations", "Company locations", "United States")}
          <div className="grid grid-cols-2 gap-3">
            {field("foundedYearMin", "Founded in or after", "2015")}
            {field("latestFundingAfter", "Last funding round after", "2023-01-01", "YYYY-MM-DD")}
            {field("totalFundingMin", "Total funding from ($)", "500000")}
            {field("totalFundingMax", "Total funding up to ($)", "50000000")}
          </div>
          {field("personTitles", "Job title keywords (optional)", "operations, strategy", "Leave empty to take everyone at the allowed seniority.")}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : "Save preset"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
