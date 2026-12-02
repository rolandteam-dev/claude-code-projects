import type { Metadata } from "next";

/**
 * Chrome for the embeddable agent-page contact form: none. It is loaded in an
 * iframe on an agent's page at therolandteam.com, so it carries no header or
 * footer, and it is kept out of search results (the page it sits in is the one
 * that should rank).
 */
export const metadata: Metadata = {
  title: "Contact",
  robots: { index: false, follow: false },
};

export default function AgentFormLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <main className="flex flex-1 flex-col bg-transparent font-sans text-ink antialiased">{children}</main>;
}
