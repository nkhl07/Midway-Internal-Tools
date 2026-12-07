import { ActionButton } from "@/components/action-button";
import { ActionForm, InlineNumber, InlineSelect } from "@/components/action-form";
import { ExportCsvButton } from "@/components/export-csv-button";
import { NativeSelect } from "@/components/native-select";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { timeAgo } from "@/lib/format";
import { CAP_MAX, CAP_MIN } from "@/server/admin/members";
import type { SessionUser } from "@/server/auth/allowlist";
import { prisma } from "@/server/db";
import { mailboxUsageToday } from "@/server/dedup/gate";
import { getEnv } from "@/server/env";
import { getDirectorySnapshot } from "@/server/sync/directory";
import { addMemberAction, mapMailboxAction, setMailboxActiveAction, setMailboxCapAction, updateMemberAction } from "../actions";

export async function MembersTab({ user }: { user: SessionUser }) {
  const now = new Date();
  const [members, directory] = await Promise.all([
    prisma.user.findMany({ orderBy: [{ active: "desc" }, { name: "asc" }], include: { mailboxes: { orderBy: { emailAddress: "asc" } } } }),
    getDirectorySnapshot(prisma),
  ]);
  const tz = getEnv().capTimezone;
  const usage = new Map<string, number>();
  await Promise.all(members.flatMap((m) => m.mailboxes.filter((b) => b.active).map(async (b) => usage.set(b.id, (await mailboxUsageToday(prisma, b.id, now, tz)).used))));

  const apolloUsers = directory?.users ?? [];
  const linked = new Map(members.filter((m) => m.apolloUserId).map((m) => [m.apolloUserId!, m.id]));
  const mapped = new Set(members.flatMap((m) => m.mailboxes.map((b) => b.apolloEmailAccountId)));
  const unmapped = (directory?.emailAccounts ?? []).filter((a) => a.email && !mapped.has(a.id));
  const activeMembers = members.filter((m) => m.active);
  const apolloName = new Map(apolloUsers.map((u) => [u.id, u.name ?? u.email ?? u.id]));
  const noMailbox = activeMembers.filter((m) => m.mailboxes.every((b) => !b.active));

  return (
    <div className="flex flex-col gap-6">
      {noMailbox.length > 0 ? (
        <Alert>
          <AlertTitle>{noMailbox.length === 1 ? `${noMailbox[0]!.name} has no mailbox` : `${noMailbox.length} members have no mailbox`}</AlertTitle>
          <AlertDescription>
            A member can&apos;t claim or enroll until one of their Apollo mailboxes is mapped to them. Mailboxes are matched automatically when the member&apos;s sign-in email is the same as their Apollo email; otherwise link their Apollo user below.
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Members</CardTitle>
          <CardDescription>Only the people listed here can sign in, with the Google account shown. Senders find, claim and enroll; admins can also change everything on this page.</CardDescription>
          <CardAction>
            <ExportCsvButton
              filename="members.csv"
              headers={["Name", "Email", "Role", "Active", "Apollo user", "Mailboxes"]}
              rows={members.map((m) => [m.name, m.email, m.role.toLowerCase(), m.active ? "yes" : "no", m.apolloUserId ? (apolloName.get(m.apolloUserId) ?? m.apolloUserId) : "", m.mailboxes.map((b) => `${b.emailAddress} (${b.dailyNewContactCap}/day${b.active ? "" : ", off"})`).join("; ")])}
            />
          </CardAction>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Member</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Apollo user</TableHead>
                <TableHead>Mailboxes and daily cap for new contacts</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {members.map((m) => (
                <TableRow key={m.id} className={m.active ? undefined : "text-muted-foreground"}>
                  <TableCell className="align-top">
                    <div className="font-medium">
                      {m.name}
                      {m.id === user.id ? <span className="font-normal text-muted-foreground"> (you)</span> : null}
                    </div>
                    <div className="text-xs text-muted-foreground">{m.email}</div>
                    {m.active ? null : <Badge variant="outline" className="mt-1">Can&apos;t sign in</Badge>}
                  </TableCell>
                  <TableCell className="align-top">
                    <InlineSelect
                      label={`Role for ${m.name}`}
                      value={m.role}
                      options={[
                        { value: "SENDER", label: "Sender" },
                        { value: "ADMIN", label: "Admin" },
                      ]}
                      action={updateMemberAction.bind(null, m.id, "role")}
                    />
                  </TableCell>
                  <TableCell className="align-top">
                    <InlineSelect
                      label={`Apollo user for ${m.name}`}
                      value={m.apolloUserId ?? ""}
                      className="max-w-56"
                      options={[
                        { value: "", label: "Not linked" },
                        ...apolloUsers.filter((u) => !linked.has(u.id) || linked.get(u.id) === m.id).map((u) => ({ value: u.id, label: u.name ? `${u.name} (${u.email ?? "no email"})` : (u.email ?? u.id) })),
                        // Keep showing a link to an Apollo user the last sync no longer lists.
                        ...(m.apolloUserId && !apolloUsers.some((u) => u.id === m.apolloUserId) ? [{ value: m.apolloUserId, label: "Linked (not in Apollo's current list)" }] : []),
                      ]}
                      action={updateMemberAction.bind(null, m.id, "apolloUserId")}
                    />
                  </TableCell>
                  <TableCell className="align-top whitespace-normal">
                    {m.mailboxes.length === 0 ? (
                      <span className="text-sm text-muted-foreground">None</span>
                    ) : (
                      <ul className="flex flex-col gap-1.5">
                        {m.mailboxes.map((b) => (
                          <li key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                            <span className={b.active ? "" : "text-muted-foreground line-through"}>{b.emailAddress}</span>
                            {b.active ? (
                              <>
                                <InlineNumber label={`Daily cap for ${b.emailAddress}`} value={b.dailyNewContactCap} min={CAP_MIN} max={CAP_MAX} suffix="a day" action={setMailboxCapAction.bind(null, b.id)} />
                                <span className="text-xs text-muted-foreground tabular-nums">{usage.get(b.id) ?? 0} used today</span>
                                <ActionButton size="xs" variant="ghost" action={setMailboxActiveAction.bind(null, b.id, false)} confirm={`Switch off ${b.emailAddress}? Nobody will be able to claim or enroll from it.`}>
                                  Switch off
                                </ActionButton>
                              </>
                            ) : (
                              <ActionButton size="xs" variant="ghost" action={setMailboxActiveAction.bind(null, b.id, true)}>
                                Switch on
                              </ActionButton>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </TableCell>
                  <TableCell className="text-right align-top">
                    {m.id === user.id ? null : m.active ? (
                      <ActionButton size="sm" variant="outline" action={updateMemberAction.bind(null, m.id, "active", "false")} confirm={`Stop ${m.name} from signing in? Their prospects and history stay.`}>
                        Deactivate
                      </ActionButton>
                    ) : (
                      <ActionButton size="sm" variant="outline" action={updateMemberAction.bind(null, m.id, "active", "true")}>
                        Reactivate
                      </ActionButton>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Apollo mailboxes not mapped to anyone</CardTitle>
          <CardDescription>
            {directory ? `Apollo's list as of ${timeAgo(directory.capturedAt, now)}. ` : "Apollo's mailbox list has not been read yet; it arrives with the first sync. "}
            Emails sent from an unmapped mailbox are still recorded, but nobody can enroll from it.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {unmapped.length === 0 ? (
            <p className="text-sm text-muted-foreground">Every mailbox Apollo lists is mapped to a member.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Mailbox</TableHead>
                  <TableHead>Apollo user</TableHead>
                  <TableHead>Give to</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {unmapped.map((a) => (
                  <TableRow key={a.id}>
                    <TableCell>
                      {a.email}
                      {a.active ? null : <Badge variant="outline" className="ml-2">Disconnected in Apollo</Badge>}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">{a.userId ? (apolloName.get(a.userId) ?? "Unknown user") : "None"}</TableCell>
                    <TableCell>
                      <InlineSelect label={`Member for ${a.email}`} value="" placeholder="Choose a member…" options={activeMembers.map((m) => ({ value: m.id, label: m.name }))} action={mapMailboxAction.bind(null, a.id)} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Add a member</CardTitle>
          <CardDescription>They sign in with Google using exactly this email address. If it matches their Apollo login, their mailbox is mapped automatically.</CardDescription>
        </CardHeader>
        <CardContent>
          <ActionForm action={addMemberAction} submitLabel="Add member" pendingLabel="Adding…">
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex w-52 flex-col gap-1.5">
                <Label htmlFor="member-name">Name</Label>
                <Input id="member-name" name="name" required maxLength={100} autoComplete="off" />
              </div>
              <div className="flex w-72 flex-col gap-1.5">
                <Label htmlFor="member-email">Google account email</Label>
                <Input id="member-email" name="email" type="email" required maxLength={200} autoComplete="off" placeholder="name@vt.edu" />
              </div>
              <div className="flex w-32 flex-col gap-1.5">
                <Label htmlFor="member-role">Role</Label>
                <NativeSelect id="member-role" name="role" defaultValue="SENDER">
                  <option value="SENDER">Sender</option>
                  <option value="ADMIN">Admin</option>
                </NativeSelect>
              </div>
            </div>
          </ActionForm>
        </CardContent>
      </Card>
    </div>
  );
}
