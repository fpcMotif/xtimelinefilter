import { describe, expect, it, vi } from "bun:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createDataLifecycle } from "@/background/data-lifecycle";
import type { CollectionsRequest } from "@/core/protocol/collections";
import { createCollectionStore } from "@/packages/folders";
import type { CollectionReplicaRemote, CollectionReplicaStatus } from "@/packages/folders/replica";

import { createMemoryArea } from "../helpers/chrome-fake";

const TYPE = "lasso:collections";

/** One Chrome profile's durable state, shared by successive service workers. */
function profile() {
  return { local: createMemoryArea(), sync: createMemoryArea(), indexedDB: new IDBFactory() };
}

function worker(storage: ReturnType<typeof profile>, remote: CollectionReplicaRemote) {
  const lifecycle = createDataLifecycle(storage.local, storage.sync, () => "shared-config", {
    open: async () =>
      createCollectionStore({ indexedDB: storage.indexedDB, keyRange: IDBKeyRange }),
    destroy: async () => true,
    replica: () => remote,
  });
  const run = (request: CollectionsRequest) => lifecycle.collections(request);
  const status = async (): Promise<CollectionReplicaStatus> => {
    const response = await run({ type: TYPE, operation: "replica-status" });
    if ("replicaStatus" in response) return response.replicaStatus;
    throw new TypeError("expected a replica-status response");
  };
  return { lifecycle, run, status };
}

const stalledRemote: CollectionReplicaRemote = {
  push: () => new Promise(() => {}),
  pull: () => new Promise(() => {}),
};

const idleRemote: CollectionReplicaRemote = {
  push: async (mutations) => ({
    results: mutations.map((mutation, index) => ({
      operationId: mutation.operationId,
      status: "accepted" as const,
      revision: index + 1,
    })),
  }),
  pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
};

describe("Collections replica status after an interrupted sync", () => {
  it("does not report a sync that died with the previous service worker as still running", async () => {
    const storage = profile();
    const first = worker(storage, stalledRemote);
    await first.lifecycle.patchSettings({
      convexUrl: "https://shared.convex.cloud",
      convexDeviceKey: "shared-device-key",
    });
    const begun = await first.run({ type: TYPE, operation: "begin" });
    if (!("token" in begun)) throw new TypeError("expected a token response");
    await first.run({
      type: TYPE,
      operation: "create-folder",
      name: "Research",
      token: begun.token,
    });
    // The first worker's own in-flight sync is still honestly "syncing".
    await vi.waitFor(async () => expect((await first.status()).state).toBe("syncing"));

    // Chrome kills that worker mid-sync. A new one wakes over the same storage.
    const second = worker(storage, idleRemote);
    const stale = await second.status();

    expect(stale.state).toBe("failed");
    expect(stale.error).toBe("The last Folder sync did not finish.");
  });
});
