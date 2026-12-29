/** Which requests a sandbox may make. `egress.ts` applies it to every one. */
export const HOSTS: readonly string[] = [
  "github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "registry.npmjs.org",
  "nodejs.org",
  "vite.plus",
  "viteplus.dev",
  "index.crates.io",
  "static.crates.io",
  "crates.io",
  "static.rust-lang.org",
  "sh.rustup.rs",
  "deb.debian.org",
];

/** Whether a sandbox may make this request. */
export function allowed(method: string, url: URL): boolean {
  if (!HOSTS.includes(url.hostname)) return false;
  if (url.port !== "" || url.username !== "" || url.password !== "") return false;
  if (method === "GET" || method === "HEAD") return true;
  // `git fetch` posts the commits it wants. `git push` uses `git-receive-pack`, which stays shut.
  return (
    method === "POST" && url.hostname === "github.com" && url.pathname.endsWith("/git-upload-pack")
  );
}
