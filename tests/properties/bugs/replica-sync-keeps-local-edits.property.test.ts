import { describe, expect, it } from "bun:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as fc from "fast-check";

import { createDataLifecycle } from "@/background/data-lifecycle";
import type { CacheObservation } from "@/core/cache-observation";
import { present } from "@/core/narrow";
import type { CollectionsRequest } from "@/core/protocol/collections";
import { createCollectionStore } from "@/packages/folders";
import type {
  CollectionReplicaRemote,
  ReplicaChange,
  ReplicaMutation,
} from "@/packages/folders/replica";

import { createMemoryArea } from "../../helpers/chrome-fake";

const TYPE = "lasso:collections";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function stallingRemote() {
  const pullStarted = deferred();
  const releasePull = deferred();
  let revision = 0;
  let stalledOnce = false;
  const changes: ReplicaChange[] = [];
  const pushedNames: string[] = [];
  const remote: CollectionReplicaRemote = {
    async push(mutations: readonly ReplicaMutation[]) {
      for (const mutation of mutations) {
        if (mutation.entity.kind === "folder" && mutation.entity.value) {
          pushedNames.push(mutation.entity.value.name);
        }
      }
      return {
        results: mutations.map((mutation) => {
          revision += 1;
          changes.push({ ...structuredClone(mutation), revision });
          return { operationId: mutation.operationId, status: "accepted" as const, revision };
        }),
      };
    },
    async pull({ cursor }) {
      if (!stalledOnce) {
        stalledOnce = true;
        pullStarted.resolve();
        await releasePull.promise;
      }
      const page = changes.filter((change) => change.revision > cursor);
      return {
        changes: structuredClone(page),
        cursor: page.at(-1)?.revision ?? cursor,
        done: true,
      };
    },
  };
  return { remote, pullStarted, releasePull, pushedNames };
}

async function installation(remote: CollectionReplicaRemote) {
  const indexedDB = new IDBFactory();
  const lifecycle = createDataLifecycle(createMemoryArea(), createMemoryArea(), () => "config", {
    open: async () => createCollectionStore({ indexedDB, keyRange: IDBKeyRange }),
    destroy: async () => true,
    replica: () => remote,
  });
  await lifecycle.patchSettings({
    convexUrl: "https://shared.convex.cloud",
    convexDeviceKey: "shared-device-key",
  });
  const run = (request: CollectionsRequest) => lifecycle.collections(request);
  const token = async (): Promise<CacheObservation> => {
    const response = await run({ type: TYPE, operation: "begin" });
    if (!("token" in response)) throw new TypeError("begin returned no token");
    return response.token;
  };
  return { run, token };
}

const folderName = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,11}$/);

describe("bug 0ad22ec: a stalled replica sync never blocks or overwrites local Folder edits", () => {
  it("renames made while a pull is stalled complete at once, and the last one survives the sync", async () => {
    await fc.assert(
      fc.asyncProperty(
        folderName,
        fc.array(folderName, { minLength: 1, maxLength: 3 }),
        async (first, renames) => {
          const { remote, pullStarted, releasePull, pushedNames } = stallingRemote();
          const { run, token } = await installation(remote);
          const created = await run({
            type: TYPE,
            operation: "create-folder",
            name: first,
            token: await token(),
          });
          if (!("folder" in created)) throw new TypeError("create-folder returned no folder");
          const { folderId } = created.folder;

          const sync = run({ type: TYPE, operation: "sync-now" });
          await pullStarted.promise;
          for (const name of renames) {
            await run({
              type: TYPE,
              operation: "rename-folder",
              folderId,
              name,
              token: await token(),
            });
          }
          releasePull.resolve();
          await sync;

          const last = present(renames.at(-1));
          const listed = await run({
            type: TYPE,
            operation: "list-folders",
            includeDeleted: false,
          });
          if (!("folders" in listed)) throw new TypeError("list-folders returned no folders");
          expect(listed.folders).toHaveLength(1);
          expect(listed.folders[0]).toMatchObject({ folderId, name: last });
          await run({ type: TYPE, operation: "sync-now" });
          expect(pushedNames.at(-1)).toBe(last);
        },
      ),
      { numRuns: 15 },
    );
  });
});
