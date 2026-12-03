import { DurableObject } from "cloudflare:workers";

/**
 * A Container snapshot of a sandbox started from the image, taken right after the bootstrap
 * (system packages and Vite+) and before anything else ran in it, so later runs skip it. It
 * holds no repository files: every run clones and installs afresh.
 */
export interface StoredSnapshot {
  id: string;
  /** Hash of what produced it; a snapshot from another image or bootstrap is not reused. */
  key: string;
  createdAt: number;
  size: number;
}

/**
 * Where agents keep their sandbox snapshots, one per agent class. A snapshot restores in any
 * Durable Object of the class that took it, so every per-issue triage agent shares one.
 */
export class SnapshotRegistry extends DurableObject<Env> {
  async get(name: string): Promise<StoredSnapshot | null> {
    return (await this.ctx.storage.get<StoredSnapshot>(name)) ?? null;
  }

  async put(name: string, snapshot: StoredSnapshot): Promise<void> {
    await this.ctx.storage.put(name, snapshot);
  }

  /** Forgets `name`'s snapshot if it is still `id`, keeping one another run saved meanwhile. */
  async deleteIf(name: string, id: string): Promise<void> {
    const stored = await this.ctx.storage.get<StoredSnapshot>(name);
    if (stored?.id === id) await this.ctx.storage.delete(name);
  }
}

/** The registry instance every agent uses. */
export function snapshotRegistry(env: Env): DurableObjectStub<SnapshotRegistry> {
  // The binding refers to this Worker by name, so its generated type is untyped.
  const namespace = env.SNAPSHOT_REGISTRY as DurableObjectNamespace<SnapshotRegistry>;
  return namespace.getByName("snapshots");
}
