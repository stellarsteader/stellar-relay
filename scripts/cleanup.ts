/** Runs the daily cleanup by hand, until nothing is left to do. Run: npm run storage:cleanup */
import { runCleanup } from "../src/lib/cleanup";

for (;;) {
  const { more, ...counts } = await runCleanup();
  console.log(JSON.stringify(counts));
  if (!more) break;
}
