import { ComingSoon } from "@/components/coming-soon";

export const metadata = { title: "My queue" };

export default function Page() {
  return <ComingSoon title="My queue" step={5} />;
}
