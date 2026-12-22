import { DurableObject } from "cloudflare:workers";
import type { BuildFailure } from "./environment.ts";

/**
 * A Container snapshot that later runs restore to skip setup. Either a tools snapshot, of a
 * sandbox started from the image and taken right after the bootstrap (system packages and
 * Vite+) before anything else ran in it, with no repository files; or a repository's
 * environment snapshot, taken right after its setup ran on a clone of the default branch
 * (`src/environment.ts`).
 */
export interface StoredSnapshot {
  id: string;
  /** Hash of what produced it; a snapshot from another image or bootstrap is not reused. */
  key: string;
  createdAt: number;
  /** For an environment snapshot, when the tools it was built on were installed. */
  toolsCreatedAt?: number;
  size: number;
}

/**
 * Where agents keep their sandbox snapshots: one tools snapshot per agent class, and one
 * environment snapshot per agent class and repository. A snapshot restores in any Durable Object
 * of the class that took it, so every per-issue triage agent shares them.
 */
export class SnapshotRegistry extends DurableObject<Env> {
  async get(name: string): Promise<StoredSnapshot | null> {
    return (await this.ctx.storage.get<StoredSnapshot>(name)) ?? null;
  }

  /** Stores `name`'s snapshot, and returns the one it replaced, for a backend to delete. */
  async put(name: string, snapshot: StoredSnapshot): Promise<StoredSnapshot | null> {
    const previous = (await this.ctx.storage.get<StoredSnapshot>(name)) ?? null;
    await this.ctx.storage.put(name, snapshot);
    return previous;
  }

  /** Forgets `name`'s snapshot if it is still `id`, keeping one another run saved meanwhile. */
  async deleteIf(name: string, id: string): Promise<void> {
    const stored = await this.ctx.storage.get<StoredSnapshot>(name);
    if (stored?.id === id) await this.ctx.storage.delete(name);
  }

  /** The last failed build of environment `name`, if any. */
  async getBuildFailure(name: string): Promise<BuildFailure | null> {
    return (await this.ctx.storage.get<BuildFailure>(`${name}:build-failed`)) ?? null;
  }

  async putBuildFailure(name: string, failure: BuildFailure): Promise<void> {
    await this.ctx.storage.put(`${name}:build-failed`, failure);
  }

  async deleteBuildFailure(name: string): Promise<void> {
    await this.ctx.storage.delete(`${name}:build-failed`);
  }
}

/** The registry instance every agent uses. */
export function snapshotRegistry(env: Env): DurableObjectStub<SnapshotRegistry> {
  // The binding refers to this Worker by name, so its generated type is untyped.
  const namespace = env.SNAPSHOT_REGISTRY as DurableObjectNamespace<SnapshotRegistry>;
  return namespace.getByName("snapshots");
}
