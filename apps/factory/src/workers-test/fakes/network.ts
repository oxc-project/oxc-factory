/**
 * The one MSW network the fakes answer on.
 *
 * `cloudflare:test` no longer exports `fetchMock`; its request-mocking example uses MSW with
 * `@msw/cloudflare`, whose `setupNetwork()` patches the isolate's `fetch`. The Worker, its Durable
 * Objects and the tests share that isolate, so a handler answers a call made from any of them.
 */
import { setupNetwork } from "@msw/cloudflare";

/** The network `setupFakes()` enables and installs the fakes' handlers on. */
export const network = setupNetwork();
