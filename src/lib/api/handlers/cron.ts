import { runCleanup } from "../../cleanup";
import { endpoint } from "../endpoint";

export const cronEndpoints = [
  endpoint({
    method: "GET",
    path: "/api/cron/cleanup",
    id: "runCleanup",
    summary:
      "Delete expired uploads, leftover staging copies and expired records (daily, see vercel.json)",
    auth: "cron",
    bare: true,
    async handler() {
      const counts = await runCleanup();
      console.info(JSON.stringify({ action: "cleanup", ...counts }));
      return { data: counts };
    },
  }),
];
