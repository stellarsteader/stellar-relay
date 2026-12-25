const LEGACY_HOSTS = new Set(["relay.stellarsteader.com", "www.relay.stellarsteader.com"]);
const CANONICAL_ORIGIN = "https://stellarrelay.app";

/**
 * Where a request to an old host goes: the same address on the current one. Null for any other host.
 * The path is put behind a fixed origin, never resolved against it, so that `//host` in it stays a path.
 */
export function legacyRedirect(host: string | null, pathname: string, search: string) {
  if (!host || !LEGACY_HOSTS.has(host.split(":")[0].toLowerCase())) return null;
  return `${CANONICAL_ORIGIN}/${pathname.replace(/^[/\\]+/, "").replaceAll("\\", "%5C")}${search}`;
}
