import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import "./globals.css";

export const metadata: Metadata = {
  title: "Books — Mike S Roland LLC",
  description: "Internal review for The Roland Team ledger.",
};

const links = [
  ["/", "Review"],
  ["/closings", "Closings"],
  ["/periods", "Periods"],
  ["/reports", "Reports"],
  ["/pnl-review", "P&L Review"],
];

export default function RootLayout({ children }: { children: ReactNode }) {
  const dev = !process.env.GOOGLE_OAUTH_CLIENT_ID;
  return (
    <html lang="en">
      <body>
        <div className="app">
          <aside>
            <p className="mark">Books</p>
            <p className="sub">Mike S Roland LLC</p>
            <nav>
              {links.map(([href, label]) => (
                <Link key={href} href={href}>
                  {label}
                </Link>
              ))}
            </nav>
          </aside>
          <main>
            {dev ? (
              <p className="banner">
                Local review mode. Google sign-in turns on when GOOGLE_OAUTH_CLIENT_ID and
                AUTH_ALLOWED_EMAILS are set.
              </p>
            ) : null}
            {children}
          </main>
        </div>
      </body>
    </html>
  );
}
