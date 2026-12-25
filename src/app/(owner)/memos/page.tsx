import Notes from "@/components/notes";
import { requireOwnerPage } from "@/lib/web-permissions";
export default async function Page() {
  return <Notes kind="memo" timeZone={(await requireOwnerPage()).timeZone} />;
}
