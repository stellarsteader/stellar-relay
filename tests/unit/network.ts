/**
 * Checks which clients share a per-network limit.
 * Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { networkKey, networkPrefix } from "../../src/lib/network";

let checks = 0;
const equal = (actual: unknown, expected: unknown, label: string) => {
  assert.equal(actual, expected, label);
  checks++;
};

const network = "2001:db8:1:2::/64";
const prefixes: [input: string | null | undefined, expected: string | null][] = [
  // IPv4
  ["203.0.113.7", "203.0.113.7"],
  ["  203.0.113.7 ", "203.0.113.7"],
  ["203.0.113.7:51234", "203.0.113.7"],
  // One /64, however it is written
  ["2001:db8:1:2::", network],
  ["2001:db8:1:2::1", network],
  ["2001:db8:1:2:ffff:ffff:ffff:ffff", network],
  ["2001:0DB8:0001:0002:0:0:0:1", network],
  ["2001:db8:1:2:3::", network],
  ["2001:db8:1:2::203.0.113.7", network],
  ["[2001:db8:1:2::1]", network],
  ["[2001:db8:1:2::1]:443", network],
  ["2001:db8:1:2::1%eth0", network],
  ["[2001:db8:1:2::1%25eth0]:443", network],
  // Its neighbours
  ["2001:db8:1:3::1", "2001:db8:1:3::/64"],
  ["2001:db8:1::1", "2001:db8:1:0::/64"],
  ["2001:db8::2:0:0:0:1", "2001:db8:0:2::/64"],
  ["::1", "0:0:0:0::/64"],
  ["::", "0:0:0:0::/64"],
  ["1::", "1:0:0:0::/64"],
  ["fe80::1%en0", "fe80:0:0:0::/64"],
  // IPv4-mapped IPv6 is the IPv4 client; look-alikes are not
  ["::ffff:203.0.113.7", "203.0.113.7"],
  ["::FFFF:cb00:7107", "203.0.113.7"],
  ["0:0:0:0:0:ffff:203.0.113.7", "203.0.113.7"],
  ["[::ffff:203.0.113.7]:443", "203.0.113.7"],
  ["::ffff:0.0.0.1", "0.0.0.1"],
  ["::203.0.113.7", "0:0:0:0::/64"],
  ["::ffff:0:203.0.113.7", "0:0:0:0::/64"],
  // Not addresses
  [undefined, null],
  [null, null],
  ["", null],
  ["  ", null],
  ["unknown", null],
  ["203.0.113", null],
  ["203.0.113.256", null],
  ["203.0.113.007", null],
  ["203.0.113.7:", null],
  ["203.0.113.7:port", null],
  ["203.0.113.7%eth0", null],
  ["2001:db8:1:2", null],
  ["2001:db8::1::2", null],
  ["2001:db8:1:2:3:4:5:6:7", null],
  ["2001:db8:1:2::g", null],
  ["::ffff:203.0.113.7:443", null],
  ["[2001:db8:1:2::1", null],
  ["2001:db8:1:2::1]", null],
  ["[2001:db8:1:2::1]x", null],
  ["[]", null],
  ["%eth0", null],
  ["203.0.113.7, 203.0.113.8", null],
  [`2001:db8:1:2::1%${"x".repeat(64)}`, null],
];
for (const [input, expected] of prefixes) equal(networkPrefix(input), expected, `${input}`);

const key = (env: Record<string, string>, headers: Record<string, string>) => {
  process.env.VERCEL = env.VERCEL ?? "";
  process.env.TRUST_PROXY = env.TRUST_PROXY ?? "";
  return networkKey(new Request("http://localhost", { headers }));
};
const [vercel, proxy] = [{ VERCEL: "1" }, { TRUST_PROXY: "1" }];
const [real, forwarded, platform] = ["x-real-ip", "x-forwarded-for", "x-vercel-forwarded-for"];
const all = { [real]: "192.0.2.1", [forwarded]: "192.0.2.2, 192.0.2.3", [platform]: "192.0.2.4" };
equal(key({}, all), "local", "no header is trusted by default");
equal(key(vercel, all), "192.0.2.4", "Vercel's own header first");
equal(key({ ...vercel, ...proxy }, all), "192.0.2.4", "Vercel's rule wins");
equal(key(vercel, { [platform]: "192.0.2.4, 192.0.2.5" }), "192.0.2.4", "its first entry");
equal(key(vercel, { [real]: "192.0.2.1" }), "192.0.2.1", "then x-real-ip");
equal(key(vercel, { [forwarded]: "192.0.2.2" }), "unknown", "never x-forwarded-for");
equal(key(proxy, all), "192.0.2.1", "a proxy's x-real-ip first");
equal(key(proxy, { [forwarded]: "192.0.2.2, 192.0.2.3" }), "192.0.2.3", "then the last hop");
equal(key(proxy, { [platform]: "192.0.2.4" }), "unknown", "not Vercel's header");
equal(key(proxy, {}), "unknown", "no address");
for (const last of ["unknown", "a".repeat(100), "203.0.113.999", ""])
  equal(
    key(proxy, { [real]: last, [forwarded]: `192.0.2.2, ${last}` }),
    "unknown",
    "malformed addresses share one key, whatever the client put before them",
  );
equal(
  key(proxy, { [real]: "2001:db8:1:2::1" }),
  key(proxy, { [real]: "2001:db8:1:2:aaaa::9" }),
  "one /64 is one network",
);

console.log(`Network checks: ${checks} passed, 0 failed`);
