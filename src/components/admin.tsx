import "server-only";
import Link from "next/link";
import { listAccounts, type Admin as Viewer } from "@/lib/admin";
import { signupSettings } from "@/lib/signup-switch";
import { storageSize } from "@/lib/storage-size";
import { pageQuery } from "@/lib/validation";
import { ConfirmedForm, RefreshAfter } from "./confirmed-form";
import { Empty, ErrorNotice, When } from "./ui";

// Rendered on the server for an admin only. The browser gets general components
// and what to put in them, so no script or style that others load tells of this area.

async function Overview({ admin, cursor }: { admin: Viewer; cursor?: string }) {
  const at = pageQuery.cursor.safeParse(cursor);
  const from = at.success ? at.data : null;
  const loaded = await Promise.all([signupSettings(), listAccounts(admin, from)]).catch(() => null);
  if (!loaded) return <ErrorNotice message="The data service is unavailable. Try again shortly." />;
  const [settings, accounts] = loaded;
  return (
    <>
      <section className="panel account-panel" aria-labelledby="signup-heading">
        <h2 id="signup-heading">New accounts</h2>
        <ConfirmedForm
          path="/api/admin/settings"
          method="PUT"
          action="Save"
          fallback={
            settings.signup_disabled
              ? "SIGNUP_DISABLED is set: sign-up is closed whatever is chosen here."
              : "Signing in and password resets go on either way."
          }
          toggle={{
            name: "signup_open",
            label: "Accept new accounts",
            checked: settings.signup_open,
            saved: ["New accounts are accepted.", "New accounts are refused."],
          }}
        />
      </section>
      <div className="panel flush">
        {accounts.data.length ? (
          <div className="usage-table" role="table" aria-label="Accounts">
            <div className="log-row log-head" role="row">
              {[
                "Account",
                "Created",
                "Last sign-in",
                "Storage",
                "Agents",
                "Deliveries",
                "Notes",
              ].map((name) => (
                <span role="columnheader" key={name}>
                  {name}
                </span>
              ))}
            </div>
            {/* On narrow screens a row is the email and one or two lines of figures, each with its name. */}
            {accounts.data.map((a) => (
              <div className="log-row" role="row" key={a.id}>
                <span role="cell" className="usage-name" title={a.id}>
                  <span>{a.email ?? "No email"}</span>
                  {!a.email_verified && <span className="tag">Unverified</span>}
                </span>
                <span role="cell">
                  <span className="unit">Created </span>
                  <When value={a.created_at} timeZone={admin.timeZone} />
                </span>
                <span role="cell">
                  <span className="unit">Last sign-in </span>
                  {a.last_sign_in_at ? (
                    <When value={a.last_sign_in_at} timeZone={admin.timeZone} />
                  ) : (
                    "never"
                  )}
                </span>
                <span role="cell">
                  {storageSize(a.storage_bytes)} / {storageSize(a.storage_limit_bytes)}
                </span>
                <span role="cell">
                  {a.agents} / {a.agent_limit}
                  <span className="unit"> agents</span>
                </span>
                <span role="cell">
                  {a.deliveries}
                  <span className="unit"> deliveries</span>
                </span>
                <span role="cell">
                  {a.notes}
                  <span className="unit"> notes</span>
                </span>
              </div>
            ))}
          </div>
        ) : (
          <Empty title="No accounts.">
            <p>Accounts appear here when they are created.</p>
          </Empty>
        )}
      </div>
      {/* Not prefetched: each page read is recorded. */}
      <div className="actions">
        {from && (
          <Link className="button secondary small" prefetch={false} href="/account?view=admin">
            Back to latest
          </Link>
        )}
        {accounts.next_cursor && (
          <Link
            className="button secondary small"
            prefetch={false}
            href={`/account?view=admin&cursor=${accounts.next_cursor}`}
          >
            Older accounts →
          </Link>
        )}
      </div>
    </>
  );
}

export default function Admin({ admin, cursor }: { admin: Viewer; cursor?: string }) {
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Admin</h1>
          <p className="muted">Accounts and their use of the service, never their content.</p>
        </div>
      </div>
      {admin.openFor ? (
        <>
          <Overview admin={admin} cursor={cursor} />
          <RefreshAfter ms={admin.openFor} />
        </>
      ) : (
        <section className="panel account-panel" aria-labelledby="enter-heading">
          <h2 id="enter-heading">Enter your password</h2>
          <ConfirmedForm
            path="/api/admin/session"
            method="POST"
            action="Continue"
            fallback="It opens this area for 15 minutes."
          />
        </section>
      )}
    </>
  );
}
