"use client";
export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className="public">
      <h1>Something could not be loaded.</h1>
      <p>Try again. If the issue continues, check the service configuration.</p>
      <button onClick={reset}>Try again</button>
    </main>
  );
}
