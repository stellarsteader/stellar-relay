/** Runs every integration test in turn and stops at the first failure. Run: npm run test:integration */
import { spawnSync } from "node:child_process";
import { root } from "./helpers";

for (const name of [
  "api",
  "shared",
  "owner-session",
  "isolation",
  "contract",
  "time-zone",
  "security",
  "limits",
  "network",
  "concurrency",
  "signup",
  "admin",
  "pages",
  "deadline",
]) {
  const began = performance.now();
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--conditions=react-server", `tests/integration/${name}.ts`],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  const seconds = ((performance.now() - began) / 1000).toFixed(1);
  if (result.status !== 0) {
    console.error(`${result.stdout}${result.stderr}FAIL ${name} (${seconds}s)`);
    process.exit(1);
  }
  console.log(
    `PASS ${name}: ${/Completed (\d+) checks/.exec(result.stdout)?.[1]} checks (${seconds}s)`,
  );
}
