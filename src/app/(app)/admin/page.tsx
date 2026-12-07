import { ComingSoon } from "@/components/coming-soon";
import { requireAdmin } from "@/server/auth/session";

export const metadata = { title: "Admin" };

export default async function Page() {
  await requireAdmin();
  return <ComingSoon title="Admin" step={8} />;
}
