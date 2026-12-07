import { PageHeader } from "@/components/page-header";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { STAGE_LABEL, STAGE_ORDER } from "@/lib/stages";
import { requireUser } from "@/server/auth/session";
import { prisma } from "@/server/db";

export const metadata = { title: "Pipeline" };

export default async function PipelinePage() {
  await requireUser();
  const counts = await prisma.prospect.groupBy({ by: ["stage"], _count: { _all: true } });
  const byStage = new Map(counts.map((c) => [c.stage, c._count._all]));
  return (
    <>
      <PageHeader title="Pipeline" description="Prospects by stage. The board and table views are built in step 7." />
      <Table className="max-w-md">
        <TableHeader>
          <TableRow>
            <TableHead>Stage</TableHead>
            <TableHead className="text-right">Prospects</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {STAGE_ORDER.map((stage) => (
            <TableRow key={stage}>
              <TableCell>{STAGE_LABEL[stage]}</TableCell>
              <TableCell className="text-right tabular-nums">{byStage.get(stage) ?? 0}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </>
  );
}
