/** Which file names an upload may have, and how older names are shown. Run: tsx tests/unit/file-names.ts */
import { visibleName } from "../../src/lib/file-name";
import { uploadInput } from "../../src/lib/validation";

let passed = 0,
  failed = 0;
function check(condition: boolean, label: string) {
  if (condition) passed++;
  else {
    failed++;
    console.error(`FAIL ${label}`);
  }
}
const accepted = (name: string) => uploadInput.safeParse({ name, size: 1 }).success;

for (const name of [
  "report.pdf",
  "보고서 최종.hwp",
  "تقرير.pdf",
  "a\u202fb.png",
  "😀.png",
  "é.txt",
  "می\u200cخواهم.pdf",
  "👨\u200d👩\u200d👧\u200d👦.png",
  "❤\ufe0f\u200d🔥.png",
  "क्\u200dष.txt",
])
  check(accepted(name) && visibleName(name) === name, name);
for (const name of ["", ".", "..", "a/b", "a\\b", " a", "a ", "a".repeat(201)])
  check(!accepted(name), JSON.stringify(name.slice(0, 10)));

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const hidden = [
  ...range(0x00, 0x1f),
  ...range(0x7f, 0x9f),
  ...[0x200b, 0x200e, 0x200f],
  ...range(0x202a, 0x202e),
  ...range(0x2060, 0x2064),
  ...range(0x2066, 0x2069),
  ...[0xad, 0x61c, 0x180e, 0xfeff, 0xe0061],
];
for (const code of hidden) {
  const name = `photo${String.fromCodePoint(code)}gnp.exe`;
  check(!accepted(name) && visibleName(name) === "photognp.exe", `U+${code.toString(16)}`);
}
// The joiners are refused, and dropped from older names, unless one stands between two visible characters.
for (const joiner of ["\u200c", "\u200d"])
  for (const [name, shown] of [
    [`${joiner}a.pdf`, "a.pdf"],
    [`a.pdf${joiner}`, "a.pdf"],
    [`a${joiner}${joiner}b.pdf`, "ab.pdf"],
    [`a\u200c\u200db.pdf`, "ab.pdf"],
    [`a ${joiner}b.pdf`, "a b.pdf"],
    [`a${joiner} b.pdf`, "a b.pdf"],
    [`a${joiner}\u202eb.pdf`, "ab.pdf"],
    [`a\u200b${joiner}b.pdf`, "ab.pdf"],
    [joiner, "download"],
  ])
    check(
      !accepted(name) && visibleName(name) === shown,
      JSON.stringify([...name].map((c) => c.codePointAt(0)!.toString(16))),
    );
check(visibleName("\u200b") === "download", "a name of hidden characters only");

console.log(`File name checks: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
