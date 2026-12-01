import { HeadContent, Link, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ErrorPage } from "../components/error-page.tsx";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "oxc-factory" },
      { name: "description", content: "Runs and logs of the oxc-factory agents." },
    ],
    links: [{ rel: "stylesheet", href: appCss }],
  }),
  component: RootComponent,
  notFoundComponent: NotFound,
  errorComponent: ({ error }) => (
    <RootDocument>
      <ErrorPage error={error} />
    </RootDocument>
  ),
});

function RootComponent() {
  return (
    <RootDocument>
      <Outlet />
    </RootDocument>
  );
}

function NotFound() {
  return (
    <div className="page">
      <h1>Not found</h1>
      <p className="muted">
        This page does not exist. <Link to="/">Back to the agents</Link>.
      </p>
    </div>
  );
}

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <header className="site-header">
          <div className="site-header-inner">
            <Link to="/" className="brand">
              oxc-factory
            </Link>
            <nav className="site-nav">
              <Link to="/" activeOptions={{ exact: true }} activeProps={{ className: "active" }}>
                Agents
              </Link>
            </nav>
          </div>
        </header>
        <main className="site-main">{children}</main>
        <Scripts />
      </body>
    </html>
  );
}
