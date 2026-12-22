/**
 * The factory's own logins: the GitHub App it acts as now, and the Apps it acted as before
 * (`FACTORY_FORMER_APP_LOGINS`), so a switch of Apps leaves the boards, pull requests and comments
 * the former App made counting as the factory's own. Pure, so it is unit-tested; `connectApp()` in
 * `github.ts` answers the list for its installation.
 */

/**
 * The logins whose board branches, pull requests, commits and comments count as the factory's
 * own: the current App's first, then each former App's, so the factory's work survives a switch
 * of Apps. Trust and reads accept any of them (`isOwnLogin()`, `findOwn()`); an edit or a delete
 * goes only to what the current App wrote (`current`), since an App cannot edit another App's
 * comments.
 */
export type OwnLogins = readonly [current: string, ...former: string[]];

/** A GitHub App's login, `<slug>[bot]`: what `FACTORY_FORMER_APP_LOGINS` may name. */
const APP_LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,38})\[bot\]$/;

/**
 * The former App logins `value` names, comma separated, each an App's `<slug>[bot]` as GitHub
 * spells it, in lower case (the factory compares logins exactly, `isOwnLogin()`, so an entry in
 * another case would match nothing and is left out). Absent or
 * empty names none, and an entry that is not an App's login is left out, so a typo never widens
 * what the factory trusts to a person's account.
 */
export function formerAppLogins(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => APP_LOGIN.test(entry));
}

/** `current`, then each of `former` that is not `current` again, without repeats. */
export function ownLogins(current: string, former: readonly string[] = []): OwnLogins {
  const rest = former.filter(
    (login, index) => login !== current && former.indexOf(login) === index,
  );
  return [current, ...rest];
}

/**
 * Whether `login` is one of the factory's own (`own`), the current App's or a former App's. Exact,
 * as GitHub spells the login, as the factory has always compared its own: no prefix, no other case.
 */
export function isOwnLogin(own: OwnLogins, login: string | null | undefined): boolean {
  return !!login && own.includes(login);
}

/**
 * The first of `items` that `matches` and that the current App wrote, else the first a former App
 * wrote, in `own`'s order: after a switch of Apps the current App's object is the live one, and a
 * former App's counts only until the current App has written its own. Null when none.
 */
export function findOwn<T>(
  items: readonly T[],
  own: OwnLogins,
  loginOf: (item: T) => string | null | undefined,
  matches: (item: T) => boolean = () => true,
): T | null {
  for (const login of own) {
    const found = items.find((item) => loginOf(item) === login && matches(item));
    if (found !== undefined) return found;
  }
  return null;
}
