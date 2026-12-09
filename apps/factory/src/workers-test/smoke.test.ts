import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import type { SnapshotRegistry } from "../snapshots.ts";

/**
 * The harness's own smoke test: the real entrypoint answers inside workerd, and a Durable Object
 * is reachable through its binding. The Worker's tests proper start with the Workflow runs.
 */
describe("the Workers-runtime harness", () => {
  it("calls the real entry: an unsigned webhook is rejected", async () => {
    const response = await exports.default.fetch("https://factory.test/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("Bad signature");
  });

  it("reaches a Durable Object through a real binding", async () => {
    // The binding refers to this Worker by name, so its generated type is untyped; as in
    // `src/snapshots.ts`.
    const namespace = env.SNAPSHOT_REGISTRY as DurableObjectNamespace<SnapshotRegistry>;
    const stub = namespace.getByName("smoke");
    const snapshot = { id: "snap-1", key: "tools", createdAt: 1, size: 2 };
    await stub.put("tools", snapshot);
    expect(await stub.get("tools")).toEqual(snapshot);
    expect(await stub.get("missing")).toBeNull();
  });
});
