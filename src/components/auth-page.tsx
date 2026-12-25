import Link from "next/link";
import { Icon } from "./icon";
import { Brand } from "./logo";

export function AuthPage({ children }: { children: React.ReactNode }) {
  return (
    <main className="login-page page-shell">
      <header className="top-bar">
        <Brand href="/" />
        <Link href="/agent" className="login-guide">
          API guide <Icon name="arrow" size={16} />
        </Link>
      </header>
      <div className="page-scroll login-scroll">
        <div className="login">
          <div className="login-symbol">
            <Icon name="lock" size={23} />
          </div>
          {children}
        </div>
      </div>
    </main>
  );
}
