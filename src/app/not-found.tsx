import Link from "next/link";
export default function NotFound() {
  return (
    <main className="public">
      <div className="eyebrow">404</div>
      <h1>This page is unavailable.</h1>
      <p className="muted">Check the address or return to your workspace.</p>
      <Link className="button" href="/deliveries">
        Open deliveries
      </Link>
    </main>
  );
}
