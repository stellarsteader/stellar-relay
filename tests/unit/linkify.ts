/**
 * Checks how saved text is turned into links (src/lib/linkify.ts).
 * Pure: no database, network or environment needed.
 * Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { findLinks, titleLinks, withoutLeadingTitle, type TextLink } from "../../src/lib/linkify";
import { firstLine } from "../../src/lib/validation";

let failed = 0,
  passed = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    passed++;
  } catch (e) {
    failed++;
    console.error(`✗ ${name}\n  ${(e as Error).message.split("\n").join("\n  ")}`);
  }
}
/** [shown text, href] for each link. */
const linked = (text: string, links: TextLink[] = findLinks(text)) =>
  links.map((l) => [text.slice(l.start, l.end), l.href]);
const expect = (text: string, want: [string, string][]) =>
  check(JSON.stringify(text), () => assert.deepEqual(linked(text), want));
const none = (text: string) => expect(text, []);

// Schemes: http and https keep theirs; www. and bare domains open over https.
expect("http://example.com/a", [["http://example.com/a", "http://example.com/a"]]);
expect("HTTPS://Example.com/Path", [["HTTPS://Example.com/Path", "https://example.com/Path"]]);
expect("www.example.co.kr", [["www.example.co.kr", "https://www.example.co.kr/"]]);
expect("go to example.com now", [["example.com", "https://example.com/"]]);

// Bare domains need a public TLD; file-like TLDs need a scheme or www.
none("foo.unknowntld");
none("readme.md archive.zip clip.mov");
expect("www.a.zip http://a.md https://a.mov", [
  ["www.a.zip", "https://www.a.zip/"],
  ["http://a.md", "http://a.md/"],
  ["https://a.mov", "https://a.mov/"],
]);

// localhost and IP addresses only with an explicit http(s)://.
none("localhost:3000 127.0.0.1 192.168.0.1:8080/x");
expect("http://localhost:3000/a https://10.0.0.1:8443/b", [
  ["http://localhost:3000/a", "http://localhost:3000/a"],
  ["https://10.0.0.1:8443/b", "https://10.0.0.1:8443/b"],
]);

// Email, phone, other protocols and app addresses: nothing inside them links.
none("john.doe@example.com");
none("mailto:a@example.com");
none("tel:+821012345678");
none("ftp://example.com/file");
none("//example.com/x");
none("slack://open?team=example.com");
none("intent://scan/#Intent;package=example.com;end");
none("myapp://open?url=https://example.com/a");
none("data:text/html,<example.com>");
none("javascript:alert(1)//example.com");
none("http://user:pw@example.com/");
none("example.com@host");

// Hangul ends an address; a host with Hangul is never linked.
expect("naver.me/abc에서", [["naver.me/abc", "https://naver.me/abc"]]);
expect("example.com/서울", [["example.com/", "https://example.com/"]]);
expect("naver.me에서 확인", [["naver.me", "https://naver.me/"]]);
expect("example.com입니다.", [["example.com", "https://example.com/"]]);
expect("https://example.com에서. 다음", [["https://example.com", "https://example.com/"]]);
expect("https://naver.com에서", [["https://naver.com", "https://naver.com/"]]);
expect("https://a.com/x에서/y", [["https://a.com/x", "https://a.com/x"]]);
expect("https://a.com/x.서울", [["https://a.com/x", "https://a.com/x"]]);
none("https://한글.com/abc");
none("한글.com");
none("도메인.한국");
none("http://도메인.한국/서울");
none("https://a한.com");
none("주소는example.com");

// Query and fragment kept; balanced brackets in the path kept; enclosing
// brackets and sentence punctuation left out.
expect("see https://a.com/s?q=1&r=2#top.", [
  ["https://a.com/s?q=1&r=2#top", "https://a.com/s?q=1&r=2#top"],
]);
expect("(https://en.wikipedia.org/wiki/Foo_(bar))", [
  ["https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"],
]);
expect("Visit example.com, then x.org!", [
  ["example.com", "https://example.com/"],
  ["x.org", "https://x.org/"],
]);
expect("Is it https://a.com/b?", [["https://a.com/b", "https://a.com/b"]]);

// Markdown stays as written; only the address is a link.
expect("[문구](https://a.com/x?y=1#z).", [["https://a.com/x?y=1#z", "https://a.com/x?y=1#z"]]);

// Several addresses, with and without spaces between them.
expect("https://a.com,https://b.com x.com;y.net\nwww.c.org", [
  ["https://a.com", "https://a.com/"],
  ["https://b.com", "https://b.com/"],
  ["x.com", "https://x.com/"],
  ["y.net", "https://y.net/"],
  ["www.c.org", "https://www.c.org/"],
]);

// Only valid http(s) URLs are produced.
check("every href is http(s)", () => {
  const text = "a.com http://b.com https://c.com/x www.d.org ftp://e.com mailto:f@g.com";
  for (const l of findLinks(text)) assert.match(l.href, /^https?:\/\/[^/]/);
});

// Positions index the original text, so the text around links is kept as-is.
check("text and spacing kept", () => {
  const text = "  first line\n\nhttps://a.com/x  \t then\n";
  const [l] = findLinks(text);
  assert.equal(text.slice(l.start, l.end), "https://a.com/x");
  assert.equal(text.slice(0, l.start), "  first line\n\n");
});

// Automatic titles: an address cut off by the 200-unit limit stays plain in
// the title; the body links it in full.
check("cut-off address in an automatic title", () => {
  const body = `see https://example.com/${"a".repeat(260)} end\nsecond line`;
  const title = firstLine(body);
  assert.equal(title.length, 200);
  assert.deepEqual(titleLinks(title, body), []);
  assert.equal(findLinks(body)[0].end, 4 + 20 + 260);
});
check("cut at a code point boundary", () => {
  const body = `${"가".repeat(190)}😀 https://a.com/${"b".repeat(20)}`;
  const title = firstLine(body);
  assert.deepEqual(titleLinks(title, body), []);
  assert.equal(linked(body).length, 1);
});
check("whole address in a title still links", () => {
  assert.deepEqual(
    linked("Read https://a.com", titleLinks("Read https://a.com", "Read https://a.com and more")),
    [["https://a.com", "https://a.com/"]],
  );
  assert.deepEqual(linked("x.com/a", titleLinks("x.com/a", "x.com/a")), [
    ["x.com/a", "https://x.com/a"],
  ]);
});
check("own title equal to the body's start", () => {
  const body = "Call https://a.com/support today";
  assert.deepEqual(linked("Call", titleLinks("Call", body)), []);
});

// Reminder bodies drop a repeated title, unless the cut splits an address.
check("reminder title removed from the body", () => {
  const body = "Dentist\nhttps://clinic.example/book";
  const r = withoutLeadingTitle("Dentist", body, findLinks(body));
  assert.equal(r.body, "https://clinic.example/book");
  assert.deepEqual(linked(r.body, r.links), [
    ["https://clinic.example/book", "https://clinic.example/book"],
  ]);
});
check("reminder body kept whole when the title cuts an address", () => {
  const body = `https://example.com/${"a".repeat(260)}`;
  const title = firstLine(body);
  const r = withoutLeadingTitle(title, body, findLinks(body));
  assert.equal(r.body, body);
  assert.deepEqual(linked(r.body, r.links), [[body, body]]);
});
check("reminder title that only shares letters", () => {
  const body = "Pay https://bank.example now";
  const r = withoutLeadingTitle("Pay", body, findLinks(body));
  assert.equal(r.body, " https://bank.example now");
  assert.deepEqual(linked(r.body, r.links), [["https://bank.example", "https://bank.example/"]]);
});

// Length: a 50,000-character body, also one with no spaces at all.
check("50,000 characters stay fast", () => {
  const mixed = "텍스트 https://example.com/path?q=1 그리고 www.naver.com에서 abc한글def "
    .repeat(1000)
    .slice(0, 50_000);
  const dense = "a.com,b.org;".repeat(5000).slice(0, 50_000);
  const alternating = "a가".repeat(25_000);
  for (const text of [mixed, dense, alternating]) {
    const t = performance.now();
    findLinks(text);
    assert.ok(performance.now() - t < 1000, `took ${Math.round(performance.now() - t)}ms`);
  }
  assert.ok(findLinks(mixed).length > 1000);
  assert.ok(findLinks(dense).length > 1000);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
