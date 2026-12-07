import { PageHeader } from "@/components/page-header";

/** Placeholder for routes that a later build step fills in. */
export function ComingSoon({ title, step }: { title: string; step: number }) {
  return (
    <>
      <PageHeader title={title} />
      <p className="text-sm text-muted-foreground">This page is built in step {step} of the build order.</p>
    </>
  );
}
