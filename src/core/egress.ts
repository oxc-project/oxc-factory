/**
 * The sandbox's only way out. The container starts with no internet, and requests to these hosts
 * come here. Only reads pass: nothing in a sandbox can publish a package, push, or send data away
 * in a request body.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { allowed } from "./network.ts";

export class Egress extends WorkerEntrypoint {
  override async fetch(request: Request): Promise<Response> {
    // The intercept matched the TLS name, but this URL comes from the Host header.
    if (!allowed(request.method, new URL(request.url))) {
      return new Response("The factory's sandbox cannot reach this.\n", { status: 403 });
    }
    // Redirects go back to the sandbox, so each hop is checked here.
    return fetch(request, { redirect: "manual" });
  }
}
