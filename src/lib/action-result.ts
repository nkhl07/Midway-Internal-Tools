/** What every server action returns to the client: a message to show, never a thrown error. */
export type ActionResult = { ok: true; message?: string } | { ok: false; message: string };
