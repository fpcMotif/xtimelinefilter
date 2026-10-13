import { describe, expect, it, vi } from "bun:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createDataLifecycle } from "@/background/data-lifecycle";
import type { CacheObservation } from "@/core/cache-observation";
import type { CollectionsRequest } from "@/core/protocol/collections";
import { STORAGE_KEYS } from "@/core/storage-keys";
import { createCollectionStore } from "@/packages/folders";
import type { CollectionReplicaRemote } from "@/packages/folders/replica";

import { createMemoryArea } from "../helpers/chrome-fake";

const TYPE = "lasso:collections";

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

describe("Collections replica settings read", () => {
  it("does not overwrite a settings patch that lands while a background sync reads settings", async () => {
    // Settings from an older build: complete Mirror credentials, no config id yet.
    // Reading them canonicalizes and writes, which must stay inside the storage queue.
    const memory = createMemoryArea({
      [STORAGE_KEYS.settingsMigration]: "complete",
      [STORAGE_KEYS.settings]: {
        convexUrl: "https://shared.convex.cloud",
        convexDeviceKey: "shared-device-key",
      },
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    let armed = false;
    const local = {
      ...memory,
      async get(keys?: string | string[] | null) {
        const result = await memory.get(keys);
        if (armed && keys === STORAGE_KEYS.settings && !held) {
          held = true;
          await released;
        }
        return result;
      },
    };
    const indexedDB = new IDBFactory();
    const lifecycle = createDataLifecycle(local, createMemoryArea(), () => "shared-config", {
      open: async () => createCollectionStore({ indexedDB, keyRange: IDBKeyRange }),
      destroy: async () => true,
      replica: () => idleRemote,
    });
    const run = (request: CollectionsRequest) => lifecycle.collections(request);
    const begun = (await run({ type: TYPE, operation: "begin" })) as { token: CacheObservation };

    armed = true;
    // A fenced write schedules the background sync, which reads settings first.
    await run({ type: TYPE, operation: "create-folder", name: "Research", token: begun.token });
    await vi.waitFor(() => expect(held).toBe(true));

    const patched = lifecycle.patchSettings({ highContrast: true });
    // Give an unqueued patch time to finish before the stale read resumes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await patched;
    await run({ type: TYPE, operation: "sync-now" });

    expect((await lifecycle.readSettings()).highContrast).toBe(true);
  });
});
