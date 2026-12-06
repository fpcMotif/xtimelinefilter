import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it, vi } from "bun:test";

import { createCollectionStore, FOLDERS_DB_NAME, FOLDERS_DB_VERSION } from "../index";
import {
  isReplicatedCollectionStore,
  type CollectionReplicaConfig,
  type CollectionReplicaRemote,
  type ReplicaChange,
  type ReplicaPullResponse,
  type ReplicaPushResponse,
  type ReplicatedCollectionStore,
} from "../replica";
import { capture } from "./fixtures";

const cfg: CollectionReplicaConfig = { configurationId: "cfg-1" };

async function openReplicated(): Promise<{
  store: ReplicatedCollectionStore;
  indexedDB: IDBFactory;
}> {
  const indexedDB = new IDBFactory();
  const raw = await createCollectionStore({ indexedDB, keyRange: IDBKeyRange });
  if (!isReplicatedCollectionStore(raw)) throw new Error("Expected replicated store");
  return { store: raw, indexedDB };
}

async function openRawDb(indexedDB: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(FOLDERS_DB_NAME, FOLDERS_DB_VERSION);
    req.addEventListener("success", () => resolve(req.result));
    req.addEventListener("error", () => reject(req.error));
  });
}

async function readStoreRows<T>(indexedDB: IDBFactory, storeName: string): Promise<T[]> {
  const db = await openRawDb(indexedDB);
  const rows = await new Promise<T[]>((resolve, reject) => {
    const tx = db.transaction([storeName], "readonly");
    const req = tx.objectStore(storeName).getAll();
    tx.addEventListener("complete", () => resolve(req.result as T[]));
    tx.addEventListener("abort", () => reject(tx.error));
  });
  db.close();
  return rows;
}

async function writeStoreRow(
  indexedDB: IDBFactory,
  storeName: string,
  value: unknown,
): Promise<void> {
  const db = await openRawDb(indexedDB);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([storeName], "readwrite");
    tx.objectStore(storeName).put(value);
    tx.addEventListener("complete", () => resolve());
    tx.addEventListener("abort", () => reject(tx.error));
  });
  db.close();
}

async function deleteStoreRow(
  indexedDB: IDBFactory,
  storeName: string,
  key: IDBValidKey,
): Promise<void> {
  const db = await openRawDb(indexedDB);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([storeName], "readwrite");
    tx.objectStore(storeName).delete(key);
    tx.addEventListener("complete", () => resolve());
    tx.addEventListener("abort", () => reject(tx.error));
  });
  db.close();
}

describe("replica-store", () => {
  it("checks isReplicatedCollectionStore and initial status", async () => {
    const inert = await createCollectionStore({});
    expect(isReplicatedCollectionStore(inert)).toBe(false);

    const { store } = await openReplicated();
    expect(isReplicatedCollectionStore(store)).toBe(true);
    await expect(store.replicaStatus(cfg)).resolves.toEqual({
      state: "local-only",
      updatedAt: null,
      error: null,
      conflicts: 0,
    });
    store.close();
  });

  it("skips push-echo on pull when push returns contiguous accepted revisions", async () => {
    const { store, indexedDB } = await openReplicated();
    const f1 = await store.createFolder({ name: "F1" });
    await store.savePost({ folderId: f1.folderId, capture: capture("p1") });
    await store.recordBookmarkEvidence({
      statusId: "p1",
      xAccountId: "acct-1",
      outcome: "confirmed",
      observedAt: 10,
    });

    let head = 0;
    const changes: ReplicaChange[] = [];
    const pullCursors: number[] = [];
    const remote: CollectionReplicaRemote = {
      push: vi.fn<CollectionReplicaRemote["push"]>(async (mutations) => ({
        results: mutations.map((mutation) => {
          head += 1;
          changes.push({ ...structuredClone(mutation), revision: head });
          return { operationId: mutation.operationId, status: "accepted" as const, revision: head };
        }),
      })),
      pull: vi.fn<CollectionReplicaRemote["pull"]>(async ({ cursor }) => {
        pullCursors.push(cursor);
        const page = changes.filter((c) => c.revision > cursor);
        return {
          changes: structuredClone(page),
          cursor: page.at(-1)?.revision ?? cursor,
          done: true,
        };
      }),
    };

    const status1 = await store.synchronizeReplica(cfg, remote);
    expect(status1.state).toBe("current");
    expect(pullCursors).toEqual([4]);
    expect(await readStoreRows(indexedDB, "replicaOutbox")).toEqual([]);
    const states = await readStoreRows<{ revision: number }>(indexedDB, "replicaEntityState");
    expect(states.map((s) => s.revision).toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4]);

    await store.deleteSavedPost({ statusId: "p1" });
    await store.deleteFolder({ folderId: f1.folderId, disposition: "keep-posts" });
    const status2 = await store.synchronizeReplica(cfg, remote);
    expect(status2.state).toBe("current");
    expect(pullCursors).toEqual([4, 8]);
    expect(await readStoreRows(indexedDB, "replicaOutbox")).toEqual([]);

    const status3 = await store.synchronizeReplica(cfg, remote);
    expect(status3.state).toBe("current");
    expect(pullCursors).toEqual([4, 8, 8]);
    await expect(store.replicaStatus(cfg)).resolves.toMatchObject({ state: "current" });
    store.close();
  });

  it("falls back to pull from last confirmed cursor on gap, conflict, unchanged, or prior accepted row", async () => {
    const { store, indexedDB } = await openReplicated();
    const f1 = await store.createFolder({ name: "F1" });
    const otherFolderChange: ReplicaChange = {
      operationId: "other-op",
      baseRevision: 0,
      revision: 1,
      entity: {
        kind: "folder",
        key: '["folder","fld_remote000000000001"]',
        folderId: "fld_remote000000000001",
        value: {
          folderId: "fld_remote000000000001",
          name: "Remote",
          sortIndex: 1,
          createdAt: 5,
          updatedAt: 5,
          deletedAt: null,
        },
      },
    };
    const gapPullCursors: number[] = [];
    const gapRemote: CollectionReplicaRemote = {
      push: vi.fn<CollectionReplicaRemote["push"]>(async (mutations) => ({
        results: mutations.map((mutation) => ({
          operationId: mutation.operationId,
          status: "accepted" as const,
          revision: 2,
        })),
      })),
      pull: vi.fn<CollectionReplicaRemote["pull"]>(async ({ cursor }) => {
        gapPullCursors.push(cursor);
        return { changes: [otherFolderChange], cursor: 2, done: true };
      }),
    };
    await store.synchronizeReplica(cfg, gapRemote);
    expect(gapPullCursors).toEqual([0]);
    expect((await store.listFolders({})).map((f) => f.name)).toContain("Remote");

    await store.renameFolder({ folderId: f1.folderId, name: "F1-v2" });
    const conflictRemote: CollectionReplicaRemote = {
      push: vi.fn<CollectionReplicaRemote["push"]>(async (mutations) => ({
        results: mutations.map((mutation) => ({
          operationId: mutation.operationId,
          status: "conflict" as const,
          revision: 2,
        })),
      })),
      pull: vi.fn<CollectionReplicaRemote["pull"]>(async ({ cursor }) => ({
        changes: [],
        cursor,
        done: true,
      })),
    };
    const conflictStatus = await store.synchronizeReplica(cfg, conflictRemote);
    expect(conflictStatus.state).toBe("conflict");
    expect(conflictStatus.conflicts).toBe(1);

    await store.renameFolder({ folderId: f1.folderId, name: "F1-v3" });
    const unchangedPullCursors: number[] = [];
    const unchangedRemote: CollectionReplicaRemote = {
      push: vi.fn<CollectionReplicaRemote["push"]>(async (mutations) => ({
        results: mutations.map((mutation) => ({
          operationId: mutation.operationId,
          status: "accepted" as const,
          revision: 3,
          unchanged: true,
        })),
      })),
      pull: vi.fn<CollectionReplicaRemote["pull"]>(async ({ cursor }) => {
        unchangedPullCursors.push(cursor);
        return { changes: [], cursor, done: true };
      }),
    };
    const unchangedStatus = await store.synchronizeReplica(cfg, unchangedRemote);
    expect(unchangedStatus.state).toBe("current");
    expect(unchangedPullCursors).toEqual([2]);

    await writeStoreRow(indexedDB, "replicaOutbox", {
      configurationId: cfg.configurationId,
      key: '["folder","fld_stale_accepted"]',
      entity: {
        kind: "folder",
        key: '["folder","fld_stale_accepted"]',
        folderId: "fld_stale_accepted",
        value: null,
      },
      fingerprint: "x",
      revision: 3,
      operationId: "stale-accepted-op",
      state: "accepted",
    });
    await store.renameFolder({ folderId: f1.folderId, name: "F1-v4" });
    const staleAcceptedCursors: number[] = [];
    const staleAcceptedRemote: CollectionReplicaRemote = {
      push: vi.fn<CollectionReplicaRemote["push"]>(async (mutations) => ({
        results: mutations.map((mutation) => ({
          operationId: mutation.operationId,
          status: "accepted" as const,
          revision: 4,
        })),
      })),
      pull: vi.fn<CollectionReplicaRemote["pull"]>(async ({ cursor }) => {
        staleAcceptedCursors.push(cursor);
        return {
          changes: [
            {
              operationId: "stale-accepted-op",
              baseRevision: 0,
              revision: 3,
              entity: {
                kind: "folder",
                key: '["folder","fld_stale_accepted"]',
                folderId: "fld_stale_accepted",
                value: null,
              },
            },
          ],
          cursor: 4,
          done: true,
        };
      }),
    };
    await store.synchronizeReplica(cfg, staleAcceptedRemote);
    expect(staleAcceptedCursors).toEqual([2]);
    store.close();
  });

  it("handles compacted pull pages with empty changes, intermediate deletions, and remote tombstones", async () => {
    const { store } = await openReplicated();
    const fId = "fld_00000000000000000001";
    const sId = "100";
    const remoteChanges: ReplicaPullResponse[] = [
      {
        changes: [
          {
            operationId: "op1",
            baseRevision: 0,
            revision: 1,
            entity: {
              kind: "folder",
              key: `["folder","${fId}"]`,
              folderId: fId,
              value: {
                folderId: fId,
                name: "Inbox",
                sortIndex: 0,
                createdAt: 1,
                updatedAt: 1,
                deletedAt: null,
              },
            },
          },
          {
            operationId: "op2",
            baseRevision: 0,
            revision: 2,
            entity: {
              kind: "saved-post",
              key: `["saved-post","${sId}"]`,
              statusId: sId,
              value: {
                statusId: sId,
                permalink: null,
                media: [],
                capturedAt: 2,
                note: "",
                tags: [],
              },
            },
          },
          {
            operationId: "op3",
            baseRevision: 0,
            revision: 3,
            entity: {
              kind: "folder-membership",
              key: `["folder-membership","${fId}","${sId}"]`,
              folderId: fId,
              statusId: sId,
              value: { folderId: fId, statusId: sId, addedAt: 3 },
            },
          },
          {
            operationId: "op4",
            baseRevision: 0,
            revision: 4,
            entity: {
              kind: "bookmark-evidence",
              key: `["bookmark-evidence","${sId}","acc1"]`,
              statusId: sId,
              xAccountId: "acc1",
              value: { statusId: sId, xAccountId: "acc1", outcome: "confirmed", observedAt: 4 },
            },
          },
        ],
        cursor: 6,
        done: false,
      },
      {
        changes: [],
        cursor: 10,
        done: false,
      },
      {
        changes: [
          {
            operationId: "op5",
            baseRevision: 4,
            revision: 11,
            entity: {
              kind: "bookmark-evidence",
              key: `["bookmark-evidence","${sId}","acc1"]`,
              statusId: sId,
              xAccountId: "acc1",
              value: null,
            },
          },
          {
            operationId: "op6",
            baseRevision: 3,
            revision: 12,
            entity: {
              kind: "folder-membership",
              key: `["folder-membership","${fId}","${sId}"]`,
              folderId: fId,
              statusId: sId,
              value: null,
            },
          },
          {
            operationId: "op7",
            baseRevision: 2,
            revision: 13,
            entity: {
              kind: "saved-post",
              key: `["saved-post","${sId}"]`,
              statusId: sId,
              value: null,
            },
          },
          {
            operationId: "op8",
            baseRevision: 1,
            revision: 14,
            entity: {
              kind: "folder",
              key: `["folder","${fId}"]`,
              folderId: fId,
              value: null,
            },
          },
        ],
        cursor: 14,
        done: true,
      },
    ];
    let pageIdx = 0;
    const remote: CollectionReplicaRemote = {
      push: async () => ({ results: [] }),
      pull: async () => remoteChanges[pageIdx++]!,
    };

    const status = await store.synchronizeReplica(cfg, remote);
    expect(status.state).toBe("current");
    expect(await store.listFolders({ includeDeleted: true })).toEqual([]);
    expect(await store.getSavedPost({ statusId: sId })).toBeNull();
    expect(await store.foldersHolding({ statusId: sId })).toEqual([]);
    expect(await store.listBookmarkEvidence({ statusId: sId })).toEqual([]);
    store.close();
  });

  it("assigns atomic groups across multiple reorders and splits batches at 256 mutations", async () => {
    const { store, indexedDB } = await openReplicated();
    const f1 = await store.createFolder({ name: "A" });
    const f2 = await store.createFolder({ name: "B" });
    await store.reorderFolders({ folderIds: [f2.folderId, f1.folderId] });
    const failOnce: CollectionReplicaRemote = {
      push: async () => {
        throw new Error("temporary");
      },
      pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
    };
    await store.synchronizeReplica(cfg, failOnce);
    await store.synchronizeReplica(cfg, failOnce);

    for (let i = 0; i < 128; i += 1) {
      await store.savePost({ folderId: f1.folderId, capture: capture(`post-${i}`) });
    }
    const batches: number[] = [];
    let rev = 0;
    const batchRemote: CollectionReplicaRemote = {
      push: async (mutations) => {
        batches.push(mutations.length);
        return {
          results: mutations.map((mutation) => ({
            operationId: mutation.operationId,
            status: "accepted" as const,
            revision: ++rev,
          })),
        };
      },
      pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
    };
    const res = await store.synchronizeReplica(cfg, batchRemote);
    expect(res.state).toBe("current");
    expect(batches).toEqual([256, 2]);

    const { store: batch2Store } = await openReplicated();
    const bf1 = await batch2Store.createFolder({ name: "BF1" });
    for (let i = 0; i < 127; i += 1) {
      await batch2Store.savePost({ folderId: bf1.folderId, capture: capture(`bp-${i}`) });
    }
    const exactBatches: number[] = [];
    await batch2Store.synchronizeReplica(cfg, {
      push: async (mutations) => {
        exactBatches.push(mutations.length);
        return {
          results: mutations.map((m, i) => ({
            operationId: m.operationId,
            status: "accepted" as const,
            revision: i + 1,
          })),
        };
      },
      pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
    });
    expect(exactBatches).toEqual([255]);

    const { store: splitGroupStore, indexedDB: splitIdb } = await openReplicated();
    const splitDb = await openRawDb(splitIdb);
    await new Promise<void>((resolve, reject) => {
      const tx = splitDb.transaction(["replicaOutbox"], "readwrite");
      const outbox = tx.objectStore("replicaOutbox");
      for (let i = 0; i < 255; i += 1) {
        const fid = `fld_000_${String(i).padStart(3, "0")}`;
        outbox.put({
          configurationId: cfg.configurationId,
          key: `["folder","${fid}"]`,
          entity: { kind: "folder", key: `["folder","${fid}"]`, folderId: fid, value: null },
          fingerprint: "x",
          revision: 0,
          operationId: `split-single-${i}`,
          state: "pending",
        });
      }
      for (let i = 0; i < 2; i += 1) {
        const fid = `fld_999_${i}`;
        outbox.put({
          configurationId: cfg.configurationId,
          key: `["folder","${fid}"]`,
          entity: { kind: "folder", key: `["folder","${fid}"]`, folderId: fid, value: null },
          fingerprint: "x",
          revision: 0,
          operationId: `split-grp-${i}`,
          state: "pending",
          atomicGroupId: "split-grp",
          atomicGroupSize: 2,
        });
      }
      tx.addEventListener("complete", () => resolve());
      tx.addEventListener("abort", () => reject(tx.error));
    });
    splitDb.close();
    const splitBatches: number[] = [];
    let splitRev = 0;
    await expect(
      splitGroupStore.synchronizeReplica(cfg, {
        push: async (mutations) => {
          splitBatches.push(mutations.length);
          if (splitBatches.length === 1) {
            return {
              results: mutations.map((m, i) => ({
                operationId: m.operationId,
                status: i === 0 ? ("conflict" as const) : ("accepted" as const),
                revision: i === 0 ? 1 : ++splitRev,
              })),
            };
          }
          return {
            results: mutations.map((m) => ({
              operationId: m.operationId,
              status: "accepted" as const,
              revision: ++splitRev,
            })),
          };
        },
        pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
      }),
    ).resolves.toMatchObject({ state: "conflict" });
    expect(splitBatches).toEqual([255, 2]);
    splitGroupStore.close();

    await writeStoreRow(indexedDB, "replicaOutbox", {
      configurationId: cfg.configurationId,
      key: '["folder","fld_bad_group"]',
      entity: {
        kind: "folder",
        key: '["folder","fld_bad_group"]',
        folderId: "fld_bad_group",
        value: null,
      },
      fingerprint: "x",
      revision: 0,
      operationId: "bad-g",
      state: "pending",
      atomicGroupId: "bad-g",
      atomicGroupSize: 2,
    });
    const badGroupStatus = await store.synchronizeReplica(cfg, batchRemote);
    expect(badGroupStatus.state).toBe("failed");
    expect(badGroupStatus.error).toContain("incomplete");

    await writeStoreRow(indexedDB, "replicaOutbox", {
      configurationId: cfg.configurationId,
      key: '["folder","fld_bad_group"]',
      entity: {
        kind: "folder",
        key: '["folder","fld_bad_group"]',
        folderId: "fld_bad_group",
        value: null,
      },
      fingerprint: "x",
      revision: 0,
      operationId: "huge-g",
      state: "pending",
      atomicGroupId: "huge-g",
      atomicGroupSize: 257,
    });
    for (let i = 0; i < 256; i += 1) {
      await writeStoreRow(indexedDB, "replicaOutbox", {
        configurationId: cfg.configurationId,
        key: `["folder","fld_huge_${i}"]`,
        entity: {
          kind: "folder",
          key: `["folder","fld_huge_${i}"]`,
          folderId: `fld_huge_${i}`,
          value: null,
        },
        fingerprint: "x",
        revision: 0,
        operationId: `huge-op-${i}`,
        state: "pending",
        atomicGroupId: "huge-g",
        atomicGroupSize: 257,
      });
    }
    const hugeGroupStatus = await store.synchronizeReplica(cfg, batchRemote);
    expect(hugeGroupStatus.state).toBe("failed");
    expect(hugeGroupStatus.error).toContain("exceeds the sync batch limit");

    store.close();
    batch2Store.close();
  });

  it("handles concurrent outbox mutations during push and covers all push/pull validation errors", async () => {
    const { store, indexedDB } = await openReplicated();
    const f1 = await store.createFolder({ name: "F1" });
    const f2 = await store.createFolder({ name: "F2" });

    const mutateOutboxRemote: CollectionReplicaRemote = {
      push: async (mutations): Promise<ReplicaPushResponse> => {
        await deleteStoreRow(indexedDB, "replicaOutbox", [
          cfg.configurationId,
          mutations[0]!.entity.key,
        ]);
        return {
          results: mutations.map((m, i) => ({
            operationId: m.operationId,
            status: "accepted",
            revision: i + 1,
          })),
        };
      },
      pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
    };
    await expect(store.synchronizeReplica(cfg, mutateOutboxRemote)).resolves.toMatchObject({
      state: "current",
    });

    await store.renameFolder({ folderId: f2.folderId, name: "F2-b" });
    const mutateOutboxConflictRemote: CollectionReplicaRemote = {
      push: async (mutations): Promise<ReplicaPushResponse> => {
        await deleteStoreRow(indexedDB, "replicaOutbox", [
          cfg.configurationId,
          mutations[0]!.entity.key,
        ]);
        return {
          results: mutations.map((m) => ({
            operationId: m.operationId,
            status: "conflict",
            revision: 1,
          })),
        };
      },
      pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
    };
    await expect(store.synchronizeReplica(cfg, mutateOutboxConflictRemote)).resolves.toMatchObject({
      state: "current",
    });

    await store.renameFolder({ folderId: f1.folderId, name: "F1-err" });
    const badPushAcks: ReplicaPushResponse[] = [
      { results: [] },
      { results: [{ operationId: "wrong", status: "accepted", revision: 1 }] },
      { results: [{ operationId: "any", status: "accepted", revision: 0 }] },
    ];
    for (const ack of badPushAcks) {
      const badRemote: CollectionReplicaRemote = {
        push: async (mutations) =>
          ack.results.length === 1 && ack.results[0]!.operationId === "any"
            ? {
                results: [
                  {
                    operationId: mutations[0]!.operationId,
                    status: "accepted",
                    revision: 0,
                  },
                ],
              }
            : ack,
        pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
      };
      const status = await store.synchronizeReplica(cfg, badRemote);
      expect(status.state).toBe("failed");
      expect(status.error).toContain("invalid replica acknowledgement");
    }

    const pullErrors: Array<{ page: ReplicaPullResponse; error: string }> = [
      { page: { changes: [], cursor: -1, done: true }, error: "invalid replica cursor" },
      {
        page: {
          changes: [
            {
              operationId: "op-1",
              baseRevision: 0,
              revision: 5,
              entity: {
                kind: "folder",
                key: '["folder","fld_x"]',
                folderId: "fld_x",
                value: null,
              },
            },
          ],
          cursor: 4,
          done: true,
        },
        error: "inconsistent replica cursor",
      },
      { page: { changes: [], cursor: 3, done: false }, error: "stalled replica change stream" },
      {
        page: {
          changes: [
            {
              operationId: "op-1",
              baseRevision: 0,
              revision: 3,
              entity: {
                kind: "folder",
                key: '["folder","fld_x"]',
                folderId: "fld_x",
                value: null,
              },
            },
          ],
          cursor: 3,
          done: true,
        },
        error: "unordered replica change stream",
      },
    ];
    for (const { page, error } of pullErrors) {
      const pullErrRemote: CollectionReplicaRemote = {
        push: async (mutations) => ({
          results: mutations.map((m, i) => ({
            operationId: m.operationId,
            status: "accepted",
            revision: 3 + i,
          })),
        }),
        pull: async () => page,
      };
      const status = await store.synchronizeReplica(cfg, pullErrRemote);
      expect(status.state).toBe("failed");
      expect(status.error).toContain(error);
    }

    const offlineStatus = await store.synchronizeReplica(cfg, {
      push: async () => ({ results: [] }),
      pull: async () => {
        throw new TypeError("offline");
      },
    });
    expect(offlineStatus.state).toBe("offline");

    const nonErrorStatus = await store.synchronizeReplica(cfg, {
      push: async () => ({ results: [] }),
      pull: async () => {
        throw "raw-string";
      },
    });
    expect(nonErrorStatus.state).toBe("failed");
    expect(nonErrorStatus.error).toBe("Could not synchronize Folders.");

    const nowSpy = vi.spyOn(Date, "now").mockReturnValueOnce(-1);
    await store.synchronizeReplica(cfg, {
      push: async () => ({ results: [] }),
      pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
    });
    nowSpy.mockRestore();

    store.close();
  });

  it("cancels cleanly via AbortSignal across all synchronization stages", async () => {
    const { store } = await openReplicated();
    await store.createFolder({ name: "F1" });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      store.synchronizeReplica(
        cfg,
        {
          push: async () => ({ results: [] }),
          pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
        },
        preAborted.signal,
      ),
    ).resolves.toMatchObject({ state: "local-only" });

    const abortBeforePush = new AbortController();
    abortBeforePush.abort();
    const signalSpy = {
      aborted: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    let checks = 0;
    Object.defineProperty(signalSpy, "aborted", {
      get: () => {
        checks += 1;
        return checks >= 2;
      },
    });
    await expect(
      store.synchronizeReplica(
        cfg,
        {
          push: async () => ({ results: [] }),
          pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
        },
        signalSpy,
      ),
    ).resolves.toMatchObject({ state: "local-only" });

    const abortAfterPush = new AbortController();
    await expect(
      store.synchronizeReplica(
        cfg,
        {
          push: async (mutations) => {
            abortAfterPush.abort();
            return {
              results: mutations.map((m, i) => ({
                operationId: m.operationId,
                status: "accepted",
                revision: i + 1,
              })),
            };
          },
          pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
        },
        abortAfterPush.signal,
      ),
    ).resolves.toMatchObject({ state: "local-only" });

    const abortDuringPull = new AbortController();
    await expect(
      store.synchronizeReplica(
        cfg,
        {
          push: async (mutations) => ({
            results: mutations.map((m, i) => ({
              operationId: m.operationId,
              status: "accepted",
              revision: i + 1,
            })),
          }),
          pull: async ({ cursor }) => {
            abortDuringPull.abort();
            return { changes: [], cursor, done: true };
          },
        },
        abortDuringPull.signal,
      ),
    ).resolves.toMatchObject({ state: "local-only" });

    let pullAbortChecks = 0;
    const abortBeforePull = {
      aborted: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    Object.defineProperty(abortBeforePull, "aborted", {
      get: () => {
        pullAbortChecks += 1;
        return pullAbortChecks >= 4;
      },
    });
    await expect(
      store.synchronizeReplica(
        cfg,
        {
          push: async (mutations) => ({
            results: mutations.map((m, i) => ({
              operationId: m.operationId,
              status: "accepted",
              revision: i + 1,
            })),
          }),
          pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
        },
        abortBeforePull,
      ),
    ).resolves.toMatchObject({ state: "local-only" });

    const abortInApply = new AbortController();
    const { store: applyStore } = await openReplicated();
    await applyStore.synchronizeReplica(cfg, {
      push: async () => ({ results: [] }),
      pull: async () => ({
        changes: [
          {
            operationId: "c1",
            baseRevision: 0,
            revision: 1,
            entity: {
              kind: "folder",
              key: '["folder","fld_apply_abort"]',
              folderId: "fld_apply_abort",
              value: null,
            },
          },
        ],
        cursor: 1,
        done: true,
      }),
    });

    const fBefore = await applyStore.createFolder({ name: "Before" });
    await applyStore.synchronizeReplica(cfg, {
      push: async (mutations) => ({
        results: mutations.map((m) => ({
          operationId: m.operationId,
          status: "accepted" as const,
          revision: 2,
        })),
      }),
      pull: async ({ cursor }) => ({ changes: [], cursor, done: true }),
    });
    let resolvePullGate!: () => void;
    const pullGate = new Promise<void>((resolve) => {
      resolvePullGate = resolve;
    });
    let resolvePullEntered!: () => void;
    const pullEntered = new Promise<void>((resolve) => {
      resolvePullEntered = resolve;
    });
    let localDuringPullId = "";
    const pullPromise = applyStore.synchronizeReplica(cfg, {
      push: async () => ({ results: [] }),
      pull: async () => {
        resolvePullEntered();
        await pullGate;
        return {
          changes: [
            {
              operationId: "remote-stale-new",
              baseRevision: 0,
              revision: 3,
              entity: {
                kind: "folder",
                key: `["folder","${localDuringPullId}"]`,
                folderId: localDuringPullId,
                value: {
                  folderId: localDuringPullId,
                  name: "RemoteOlderNew",
                  sortIndex: 0,
                  createdAt: 1,
                  updatedAt: 1,
                  deletedAt: null,
                },
              },
            },
            {
              operationId: "remote-stale-edit",
              baseRevision: 2,
              revision: 4,
              entity: {
                kind: "folder",
                key: `["folder","${fBefore.folderId}"]`,
                folderId: fBefore.folderId,
                value: {
                  folderId: fBefore.folderId,
                  name: "RemoteOlderEdit",
                  sortIndex: 0,
                  createdAt: 1,
                  updatedAt: 2,
                  deletedAt: null,
                },
              },
            },
          ],
          cursor: 4,
          done: true,
        };
      },
    });
    await pullEntered;
    const localDuringPullFolder = await applyStore.createFolder({ name: "LocalNew" });
    localDuringPullId = localDuringPullFolder.folderId;
    await applyStore.renameFolder({ folderId: fBefore.folderId, name: "LocalEdit" });
    resolvePullGate();
    await pullPromise;
    const foldersAfterPull = await applyStore.listFolders({});
    expect(foldersAfterPull.map((f) => f.name).toSorted()).toEqual(["LocalEdit", "LocalNew"]);

    const { store: midApplyStore } = await openReplicated();
    let midApplyChecks = 0;
    const midApplySignal = {
      aborted: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    Object.defineProperty(midApplySignal, "aborted", {
      get: () => {
        midApplyChecks += 1;
        return midApplyChecks >= 5;
      },
    });
    await expect(
      midApplyStore.synchronizeReplica(
        cfg,
        {
          push: async () => ({ results: [] }),
          pull: async () => ({
            changes: [
              {
                operationId: "c-mid",
                baseRevision: 0,
                revision: 5,
                entity: {
                  kind: "folder",
                  key: '["folder","fld_mid_abort"]',
                  folderId: "fld_mid_abort",
                  value: null,
                },
              },
            ],
            cursor: 5,
            done: true,
          }),
        },
        midApplySignal,
      ),
    ).resolves.toMatchObject({ state: "local-only" });
    midApplyStore.close();

    const { store: page2Store } = await openReplicated();
    let page2Checks = 0;
    const page2Signal = {
      aborted: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    Object.defineProperty(page2Signal, "aborted", {
      get: () => {
        page2Checks += 1;
        return page2Checks >= 4;
      },
    });
    await expect(
      page2Store.synchronizeReplica(
        cfg,
        {
          push: async () => ({ results: [] }),
          pull: async () => ({ changes: [], cursor: 5, done: false }),
        },
        page2Signal,
      ),
    ).resolves.toMatchObject({ state: "local-only" });
    page2Store.close();

    const realFactory = new IDBFactory();
    let failNextApplyTx = true;
    const wrappedFactory = {
      open(name: string, version?: number) {
        const req = realFactory.open(name, version);
        req.addEventListener("success", () => {
          const db = req.result;
          const origTx = db.transaction.bind(db);
          db.transaction = ((stores: string | string[], mode?: IDBTransactionMode) => {
            const tx = origTx(stores, mode);
            if (
              failNextApplyTx &&
              Array.isArray(stores) &&
              stores.length === 7 &&
              mode === "readwrite"
            ) {
              failNextApplyTx = false;
              queueMicrotask(() => tx.abort());
            }
            return tx;
          }) as typeof db.transaction;
        });
        return req;
      },
    } as unknown as IDBFactory;
    const txErrRaw = await createCollectionStore({
      indexedDB: wrappedFactory,
      keyRange: IDBKeyRange,
    });
    if (!isReplicatedCollectionStore(txErrRaw)) throw new Error("Expected replicated store");
    const abortedWithoutSignal = await txErrRaw.synchronizeReplica(cfg, {
      push: async () => ({ results: [] }),
      pull: async () => ({
        changes: [
          {
            operationId: "tx-abort",
            baseRevision: 0,
            revision: 1,
            entity: {
              kind: "folder",
              key: '["folder","fld_tx_abort"]',
              folderId: "fld_tx_abort",
              value: null,
            },
          },
        ],
        cursor: 1,
        done: true,
      }),
    });
    expect(abortedWithoutSignal.state).toBe("failed");

    let applySignalChecks = 0;
    const applySignal = {
      aborted: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    Object.defineProperty(applySignal, "aborted", {
      get: () => {
        applySignalChecks += 1;
        return applySignalChecks >= 4;
      },
    });
    await expect(
      applyStore.synchronizeReplica(
        cfg,
        {
          push: async (mutations) => ({
            results: mutations.map((m, i) => ({
              operationId: m.operationId,
              status: "accepted" as const,
              revision: 5 + i,
            })),
          }),
          pull: async () => ({
            changes: [
              {
                operationId: "c2",
                baseRevision: 1,
                revision: 7,
                entity: {
                  kind: "folder",
                  key: '["folder","fld_apply_abort"]',
                  folderId: "fld_apply_abort",
                  value: null,
                },
              },
            ],
            cursor: 7,
            done: true,
          }),
        },
        applySignal,
      ),
    ).resolves.toMatchObject({ state: "local-only" });
    abortInApply.abort();

    txErrRaw.close();
    store.close();
    applyStore.close();
  });
});
