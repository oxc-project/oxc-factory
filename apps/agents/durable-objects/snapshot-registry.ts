import { defineDurableObject } from "void/durable";
import { SnapshotRegistry } from "../src/factory.ts";

/** The factory's `SnapshotRegistry`, bound as `SNAPSHOT_REGISTRY` as the factory's code expects. */
export default defineDurableObject({ name: "snapshot-registry", class: SnapshotRegistry });
