"use client";

import { useState } from "react";
import { ActionButton } from "@/components/action-button";
import { Textarea } from "@/components/ui/textarea";
import { saveNoteAction } from "../../pipeline/actions";

export function NotesForm({ prospectId, initial }: { prospectId: string; initial: string }) {
  const [value, setValue] = useState(initial);
  const [saved, setSaved] = useState(initial);
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor="prospect-notes" className="sr-only">
        Notes
      </label>
      <Textarea id="prospect-notes" value={value} onChange={(e) => setValue(e.target.value)} rows={5} maxLength={5000} placeholder="Call notes, context from a reply, who to follow up with…" />
      <div>
        <ActionButton
          size="sm"
          variant="secondary"
          disabled={value === saved}
          pendingLabel="Saving…"
          action={saveNoteAction.bind(null, prospectId, value)}
          onDone={(r) => {
            if (r.ok) setSaved(value);
          }}
        >
          Save notes
        </ActionButton>
      </div>
    </div>
  );
}
