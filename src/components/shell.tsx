"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api } from "./ui";
import { Icon, type IconName } from "./icon";
import { Brand } from "./logo";

/** The browser app is the owner's; email is their sign-in address, shown in the sidebar. */
type WorkspaceIdentity = { kind: "owner"; handle: string; email?: string };

export default function Shell({
  children,
  identity,
}: {
  children: React.ReactNode;
  identity: WorkspaceIdentity;
}) {
  const path = usePathname();
  const router = useRouter();
  const [error, setError] = useState("");
  // Narrow screens: the nav is one sideways-scrolling row. Keep the current
  // page in view and mark which side has more items, so the CSS can fade it.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    const mark = () => {
      const start = el.scrollLeft > 2,
        end = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      el.dataset.more = start && end ? "both" : start ? "start" : end ? "end" : "none";
    };
    const active = el.querySelector<HTMLElement>(".nav-link.active");
    if (active && el.scrollWidth > el.clientWidth) {
      const left = active.offsetLeft - el.offsetLeft,
        right = left + active.offsetWidth;
      if (left < el.scrollLeft || right > el.scrollLeft + el.clientWidth)
        el.scrollTo({
          left: Math.max(0, left - (el.clientWidth - active.offsetWidth) / 2),
          behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
        });
    }
    mark();
    el.addEventListener("scroll", mark, { passive: true });
    window.addEventListener("resize", mark);
    return () => {
      el.removeEventListener("scroll", mark);
      window.removeEventListener("resize", mark);
    };
  }, [path]);
  const navigation = [
    ["/deliveries", "inbox", "Deliveries"],
    ["/todos", "todo", "To-dos"],
    ["/reminders", "reminder", "Reminders"],
    ["/memos", "memo", "Memos"],
    ["/agents", "agents", "Agents & keys"],
    ["/shares", "link", "Shared links"],
    ["/access", "activity", "Access log"],
    ["/account", "lock", "Account"],
  ] satisfies [string, IconName, string][];
  const currentPage =
    path === "/deliveries/new"
      ? "New delivery"
      : path.startsWith("/deliveries/")
        ? "Delivery"
        : navigation.find(([href]) => path.startsWith(href))?.[2] || "Workspace";
  async function logout() {
    try {
      await api("/api/auth/logout", { method: "POST" });
      router.push("/login");
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="app">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <header className="app-header">
        <Brand href="/deliveries" />
        <div className="workspace-location">
          <span>Workspace</span>
          <Icon name="chevron" size={13} />
          <span>{currentPage}</span>
        </div>
        <div className="header-actions">
          <Link
            href="/agent"
            className="button icon-action"
            aria-label="API guide"
            title="API guide"
          >
            <Icon name="book" size={18} />
          </Link>
          <button
            type="button"
            className="icon-action"
            aria-label="Sign out"
            title="Sign out"
            onClick={logout}
          >
            <Icon name="logout" size={18} />
          </button>
        </div>
      </header>
      <aside className="sidebar">
        <div>
          <nav aria-label="Main navigation" ref={nav}>
            {navigation.map(([href, icon, label]) => (
              <Link
                key={href}
                href={href}
                className={`nav-link ${path.startsWith(href) ? "active" : ""}`}
                aria-current={path.startsWith(href) ? "page" : undefined}
              >
                <Icon name={icon} size={18} />
                <span className="nav-label" data-label={label}>
                  {label}
                </span>
              </Link>
            ))}
          </nav>
        </div>
        <div className="sidebar-bottom">
          <Link href="/agent" className="nav-link">
            <Icon name="book" />
            API guide
          </Link>
          <Link
            className="account-row"
            href="/account"
            aria-current={path === "/account" ? "page" : undefined}
          >
            <div>
              <strong>{identity.email || "Owner"}</strong>
              <span>Owner Workspace</span>
            </div>
          </Link>
          <button className="nav-link sign-out" onClick={logout}>
            <Icon name="logout" />
            Sign out
          </button>
        </div>
      </aside>
      <main className="main" id="main-content" tabIndex={-1}>
        <div className="content">
          {error && (
            <div role="alert" className="notice error">
              {error}
            </div>
          )}
          {children}
        </div>
      </main>
    </div>
  );
}
