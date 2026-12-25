import LinkifyIt from "linkify-it";
import tlds from "tlds";

/** A web address found in plain text: the exact characters shown and where it opens. */
export type TextLink = { start: number; end: number; href: string };

// Only http(s) addresses and bare domains. Email, ftp, mailto and
// protocol-relative addresses are never recognised.
const matcher = new LinkifyIt({ fuzzyEmail: false, fuzzyIP: false, fuzzyLink: true })
  .tlds(tlds)
  .add("ftp:", null)
  .add("mailto:", null)
  .add("//", null);

const publicTlds = new Set(tlds.map((t) => t.toLowerCase()));
let punycodeTlds: Set<string> | null = null;
/** Public internationalised top-level domains, as written in punycode (xn--…). */
function isPunycodeTld(tld: string) {
  punycodeTlds ??= new Set(
    tlds
      .filter((t) => /[^\x00-\x7f]/.test(t))
      .flatMap((t) => {
        try {
          return [new URL(`http://x.${t}`).hostname.split(".").pop()!];
        } catch {
          return [];
        }
      }),
  );
  return punycodeTlds.has(tld);
}
/** Public TLDs that are also common file extensions: linked only with a scheme or www. */
const fileLikeTlds = new Set(["md", "zip", "mov"]);

const HANGUL = /\p{Script=Hangul}/u;
const HANGUL_ALL = /\p{Script=Hangul}/gu;
const HOST_CHAR = /[A-Za-z0-9.-]/;
const SCHEME_CHAR = /[A-Za-z0-9+.-]/;
const LETTER = /[A-Za-z]/;
const SPACE = /\s/;

/**
 * Hangul is never part of an address: each Hangul character becomes a space
 * (same length, so positions stay) and the matcher stops right before it.
 */
const maskHangul = (text: string) => (HANGUL.test(text) ? text.replace(HANGUL_ALL, " ") : text);

/** Index where the address's host ends (after scheme and host[:port]). */
function hostEnd(raw: string, explicit: boolean) {
  const from = explicit ? raw.indexOf("//") + 2 : 0;
  const rest = raw.slice(from).search(/[/?#]/);
  return rest < 0 ? raw.length : from + rest;
}

function toHref(raw: string, explicit: boolean) {
  try {
    const url = new URL(explicit ? raw : `https://${raw}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * What the text since the last whitespace (or the last accepted link) holds:
 * a scheme ("x:"), "://" or "@". Read once, left to right, so long text
 * without spaces stays linear.
 */
function tokenScanner(text: string) {
  let pos = 0,
    scheme = false,
    separator = false,
    at = false,
    run = 0,
    runFromLetter = false;
  const reset = () => {
    scheme = separator = at = false;
    run = 0;
    runFromLetter = false;
  };
  return {
    upTo(to: number) {
      for (; pos < to; pos++) {
        const c = text[pos];
        if (SPACE.test(c)) {
          reset();
          continue;
        }
        if (c === "@") at = true;
        if (c === ":") {
          if (run > 0 && runFromLetter) scheme = true;
          if (text[pos + 1] === "/" && text[pos + 2] === "/") separator = true;
          run = 0;
        } else if (SCHEME_CHAR.test(c)) {
          if (run++ === 0) runFromLetter = LETTER.test(c);
        } else run = 0;
      }
      return { scheme, separator, at };
    },
    restartAt(to: number) {
      pos = to;
      reset();
    },
  };
}

/** Finds web addresses in plain text. Positions are UTF-16 indexes into `text`. */
export function findLinks(text: string): TextLink[] {
  if (!text) return [];
  const masked = maskHangul(text);
  if (!matcher.pretest(masked)) return [];
  const found = matcher.match(masked) ?? [];
  const token = tokenScanner(text);
  const links: TextLink[] = [];
  for (const m of found) {
    const explicit = m.schema !== "";
    if (explicit && !/^https?:$/i.test(m.schema)) continue;
    const { index: start, lastIndex: end } = m;
    const raw = text.slice(start, end);

    // Part of an email, an app address or another protocol: not a link.
    const before = token.upTo(start);
    if (before.separator || before.at || text[end] === "@") continue;
    if (!explicit && before.scheme) continue;

    // A host that runs on through Hangul (a Korean domain name) is not linked;
    // Hangul right after a finished host, or in a path, only ends the address.
    const host = hostEnd(raw, explicit);
    if (host === raw.length && HANGUL.test(text[end] ?? "")) {
      let next = end;
      while (next < text.length && HANGUL.test(text[next])) next++;
      // A period after Korean prose ends the sentence unless a label follows.
      const after = text[next] === "." ? text[next + 1] : text[next];
      if (HOST_CHAR.test(after ?? "") || HANGUL.test(after ?? "")) continue;
    }

    const hostname = raw.slice(explicit ? raw.indexOf("//") + 2 : 0, host).replace(/:\d+$/, "");
    if (!hostname) continue;
    if (!explicit) {
      // Hangul glued to the front of a bare domain may be part of its host.
      if (HANGUL.test(text[start - 1] ?? "")) continue;
      const tld = hostname.split(".").pop()!.toLowerCase();
      if (!publicTlds.has(tld) && !(tld.startsWith("xn--") && isPunycodeTld(tld))) continue;
      if (fileLikeTlds.has(tld) && !/^www\./i.test(raw)) continue;
    }
    const href = toHref(raw, explicit);
    if (!href) continue;
    links.push({ start, end, href });
    token.restartAt(end);
  }
  return links;
}

/** The first line of a body, as the server cuts an automatic title from it. */
function firstLineOf(body: string) {
  return body.split(/\r?\n/, 1)[0];
}

/**
 * Links for a title. When the title is the start of the body's first line and
 * cut off mid-address, that address is left as plain text in the title (the
 * body links it in full).
 */
export function titleLinks(title: string, body: string): TextLink[] {
  const links = findLinks(title);
  const line = firstLineOf(body);
  if (!links.length || line.length <= title.length || !line.startsWith(title)) return links;
  const full = findLinks(line);
  return links.filter((l) => full.some((f) => f.start === l.start && f.end === l.end));
}

/** True when `index` falls inside an address of `text`, so cutting there would split it. */
function splitsLink(links: TextLink[], index: number) {
  return links.some((l) => l.start < index && index < l.end);
}

/**
 * A body without its repeated title at the start (and the line break after
 * it), with its links moved to match. The body stays whole when that cut
 * would split an address.
 */
export function withoutLeadingTitle(
  title: string,
  body: string,
  links: TextLink[],
): { body: string; links: TextLink[] } {
  if (!body.startsWith(title) || splitsLink(links, title.length)) return { body, links };
  const rest = body.slice(title.length).replace(/^\r?\n/, "");
  const cut = body.length - rest.length;
  return {
    body: rest,
    links: links
      .filter((l) => l.start >= cut)
      .map((l) => ({ ...l, start: l.start - cut, end: l.end - cut })),
  };
}
