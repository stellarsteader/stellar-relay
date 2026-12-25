import Agents from "@/components/agents";
import { requireOwnerPage } from "@/lib/web-permissions";
export default async function Page() {
  await requireOwnerPage();
  return <Agents />;
}
