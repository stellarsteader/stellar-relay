import Access from "@/components/access";
import { requireOwnerPage } from "@/lib/web-permissions";
export default async function Page() {
  await requireOwnerPage();
  return <Access />;
}
