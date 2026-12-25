import { isIP } from "node:net";

/** The eight groups of a valid IPv6 address. */
function ipv6Groups(address: string) {
  // A dotted IPv4 tail stands for the last two groups.
  const hex = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) =>
    [a * 256 + +b, c * 256 + +d].map((group) => group.toString(16)).join(":"),
  );
  const [head, tail] = hex.split("::").map((part) => (part ? part.split(":") : []));
  const zeros = tail ? Array(8 - head.length - tail.length).fill("0") : [];
  return [...head, ...zeros, ...(tail ?? [])].map((group) => parseInt(group, 16));
}

/**
 * The network a client address belongs to: an IPv4 address itself, or the /64
 * of an IPv6 address, since one client can use any address of its /64. Accepts
 * brackets, a port and a zone id; null when it is not an address.
 */
export function networkPrefix(raw: string | null | undefined): string | null {
  const text = raw?.trim();
  if (!text || text.length > 64) return null;
  const address =
    /^\[([^\]]+)\](?::\d{1,5})?$/.exec(text)?.[1] ?? text.replace(/^([\d.]+):\d{1,5}$/, "$1");
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6) return null;
  const groups = ipv6Groups(address.split("%")[0]);
  // ::ffff:a.b.c.d is the IPv4 client a.b.c.d.
  if (groups.slice(0, 5).every((group) => !group) && groups[5] === 0xffff)
    return groups
      .slice(6)
      .flatMap((group) => [group >> 8, group & 255])
      .join(".");
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

/** The one entry the trusted proxy wrote. A malformed one is not replaced by a neighbour, which the client may have sent. */
const listed = (header: string | null, index: 0 | -1) =>
  networkPrefix(header?.split(",").at(index));

/** The key of every per-network limit. Clients whose address is missing or malformed share one. */
export function networkKey(request: Request) {
  // Prefer platform-controlled x-vercel-forwarded-for on Vercel; ignore spoofable client x-forwarded-for.
  if (process.env.VERCEL === "1") {
    return (
      listed(request.headers.get("x-vercel-forwarded-for"), 0) ||
      networkPrefix(request.headers.get("x-real-ip")) ||
      "unknown"
    );
  }
  // Behind an explicit trusted single-hop proxy, take x-real-ip or rightmost x-forwarded-for.
  if (process.env.TRUST_PROXY === "1") {
    return (
      networkPrefix(request.headers.get("x-real-ip")) ||
      listed(request.headers.get("x-forwarded-for"), -1) ||
      "unknown"
    );
  }
  return "local";
}
