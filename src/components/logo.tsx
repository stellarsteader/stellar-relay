import Link from "next/link";

/*
 * Stellar Relay mark: one circle split into two quarters that pass across the centre.
 * Two parties, one handoff, read together as an "S". Built on a 24-unit grid:
 * radius 9.5, a 2-unit channel between the quarters (≈1.3px at 16px), point-symmetric.
 */
const LOGO_MARK_PATH = "M1.5 11A9.5 9.5 0 0 1 11 1.5V11ZM22.5 13A9.5 9.5 0 0 1 13 22.5V13Z";

function LogoMark({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      style={{ flexShrink: 0 }}
    >
      <path d={LOGO_MARK_PATH} />
    </svg>
  );
}

/* Self-contained lockup: size and colour come from attributes and the inherited text colour,
   so it does not depend on (or collide with) the shared `.brand-mark` tile styles. */
export function Brand({ href }: { href: string }) {
  return (
    <Link className="brand" href={href}>
      <LogoMark className="brand-logo" />
      Stellar Relay
    </Link>
  );
}
