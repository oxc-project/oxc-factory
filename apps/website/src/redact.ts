/**
 * Redacts the text the public pages and `/api` publish, before it leaves the server: the shapes a
 * credential takes in a sandbox command's output, such as the clone token a `git` command may
 * print. The factory asks its sandbox to mask the token (`SandboxAgent.#exec()`'s `mask`), and the
 * runner backend does; the container backend passes no mask on (`ContainerSandbox.exec()`), so the
 * website cannot rely on it, and the pages and `/api` are public (`apps/website/AGENTS.md`).
 *
 * Pure, so it is unit-tested. `run-log.ts` applies it to every text field the pages render, and
 * `run-view.ts` lists those fields.
 */

/** What a redacted value becomes, so a reader sees that something was removed. */
export const REDACTED = "[redacted]";

/**
 * The shapes to redact, each with the text kept before the secret. A GitHub App's token (`ghs_…`),
 * a personal access token (`ghp_…`, `ghu_…`, `gho_…`, `ghr_…`) and a fine-grained one
 * (`github_pat_…`); the token in a git URL (`x-access-token:<token>@…`); and an authorization
 * header a command echoed, which `git config --list` prints in base64.
 */
const SECRETS: readonly { pattern: RegExp; replace: string }[] = [
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, replace: REDACTED },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, replace: REDACTED },
  { pattern: /(x-access-token:)[^\s@/"']+/gi, replace: `$1${REDACTED}` },
  {
    pattern: /\b(authorization:\s*(?:basic|bearer|token)\s+)[^\s"',;]+/gi,
    replace: `$1${REDACTED}`,
  },
];

/** `text` with every credential-shaped value replaced by `[redacted]`. */
export function redactSecrets(text: string): string {
  let redacted = text;
  for (const { pattern, replace } of SECRETS) redacted = redacted.replace(pattern, replace);
  return redacted;
}
