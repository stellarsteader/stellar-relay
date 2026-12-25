/** Old addresses redirect to the current host, and to no other. Run: npm run test:unit */
import { legacyRedirect } from "../../src/lib/legacy-host";

const origin = "https://stellarrelay.app";
const old = "relay.stellarsteader.com";
const cases: [pathname: string, search: string, expected: string][] = [
  ["/", "", "/"],
  ["/deliveries/1", "?a=1&b=//x", "/deliveries/1?a=1&b=//x"],
  ["//evil.example/x", "", "/evil.example/x"],
  ["///evil.example", "?y", "/evil.example?y"],
  ["/\\evil.example", "", "/evil.example"],
  ["\\\\evil.example", "", "/evil.example"],
  ["/a\\b", "", "/a%5Cb"],
  ["/@evil.example", "", "/@evil.example"],
  ["/.evil.example", "", "/.evil.example"],
  ["/https://evil.example", "", "/https://evil.example"],
  ["/%2F%2Fevil.example", "", "/%2F%2Fevil.example"],
];
let failed = 0;
const check = (ok: boolean, label: string) => {
  if (ok) return;
  failed++;
  console.error(`FAIL ${label}`);
};
for (const [pathname, search, expected] of cases) {
  const to = legacyRedirect(old, pathname, search)!;
  check(to === origin + expected && new URL(to).origin === origin, pathname);
}
for (const host of [old, "WWW.Relay.StellarSteader.com", `${old}:443`])
  check(legacyRedirect(host, "/", "") === `${origin}/`, host);
for (const host of [null, "", "stellarrelay.app", `${old}.evil.example`])
  check(legacyRedirect(host, "/", "") === null, String(host));

console.log(`Legacy address checks: ${cases.length + 7 - failed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
