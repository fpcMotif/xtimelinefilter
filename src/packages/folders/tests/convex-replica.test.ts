import { describe, expect, it, vi } from "bun:test";

import { ConvexHttpClient } from "convex/browser";

import {
  boundedReplicaCalls,
  ConvexFolderReplica,
  type ConvexReplicaApiRefs,
  type ConvexReplicaCalls,
} from "../convex-replica";
import type { ReplicaChange, ReplicaMutation } from "../replica";
import { buildConvexFolderReplica } from "../replica-client";

const mutation: ReplicaMutation = {
  operationId: "operation-1",
  baseRevision: 0,
  entity: {
    kind: "folder",
    key: '["folder","fld_00000000000000000001"]',
    folderId: "fld_00000000000000000001",
    value: {
      folderId: "fld_00000000000000000001",
      name: "Research",
      sortIndex: 0,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
    },
  },
};

const compactPushMutation = {
  operationId: "operation-1",
  entity: {
    kind: "folder",
    folderId: "fld_00000000000000000001",
    value: {
      name: "Research",
      sortIndex: 0,
      createdAt: 1,
    },
  },
};

const compactPullChange = {
  operationId: "operation-1",
  revision: 1,
  entity: compactPushMutation.entity,
};

const change: ReplicaChange = { ...mutation, revision: 1 };

const api: ConvexReplicaApiRefs = {
  push: "folderReplica.push",
  pull: "folderReplica.pull",
};

describe("ConvexFolderReplica", () => {
  it("stamps the device key onto bounded push and pull calls without persisting it", async () => {
    const calls: ConvexReplicaCalls = {
      mutation: vi.fn(async () => ({
        results: [
          {
            status: "accepted" as const,
            revision: 1,
          },
        ],
      })),
      query: vi.fn(async () => ({ changes: [compactPullChange], cursor: 1, done: true })),
    };
    const replica = new ConvexFolderReplica(calls, api, "device-key");

    await expect(replica.push([mutation])).resolves.toEqual({
      results: [{ operationId: mutation.operationId, status: "accepted", revision: 1 }],
    });
    await expect(replica.pull({ cursor: 0, limit: 100 })).resolves.toEqual({
      changes: [change],
      cursor: 1,
      done: true,
    });
    expect(calls.mutation).toHaveBeenCalledWith(api.push, {
      deviceKey: "device-key",
      mutations: [compactPushMutation],
    });
    expect(calls.query).toHaveBeenCalledWith(api.pull, {
      deviceKey: "device-key",
      cursor: 0,
      limit: 100,
    });
  });

  it("rejects malformed pull entities before they reach local replica storage", async () => {
    const calls: ConvexReplicaCalls = {
      mutation: vi.fn(async () => ({ results: [] })),
      query: vi.fn(async () => ({
        changes: [
          {
            operationId: "operation-1",
            revision: 1,
            entity: { kind: "folder", value: null },
          },
        ],
        cursor: 1,
        done: true,
      })),
    };
    const replica = new ConvexFolderReplica(calls, api, "device-key");

    await expect(replica.pull({ cursor: 0, limit: 100 })).rejects.toThrow(
      "Invalid Convex Folder replica pull response.",
    );
  });

  it("encodes and decodes all entity kinds, optional fields, tombstones, and atomic groups", async () => {
    const mutations: ReplicaMutation[] = [
      {
        operationId: "op-f-full",
        baseRevision: 1,
        atomicGroupId: "grp-1",
        atomicGroupSize: 2,
        entity: {
          kind: "folder",
          key: '["folder","f1"]',
          folderId: "f1",
          value: {
            folderId: "f1",
            name: "F1",
            sortIndex: 0,
            createdAt: 10,
            updatedAt: 20,
            deletedAt: 30,
          },
        },
      },
      {
        operationId: "op-f-null",
        baseRevision: 0,
        entity: {
          kind: "folder",
          key: '["folder","f2"]',
          folderId: "f2",
          value: null,
        },
      },
      {
        operationId: "op-sp-full",
        baseRevision: 2,
        entity: {
          kind: "saved-post",
          key: '["saved-post","s1"]',
          statusId: "s1",
          value: {
            statusId: "s1",
            permalink: "https://x.com/a/status/1",
            author: { screenName: "a", userId: "u1" },
            text: "hello",
            media: [{ kind: "photo", url: "https://x.com/p.jpg" }, { kind: "video" }],
            postedAt: "2026-08-01",
            capturedAt: 100,
            note: "note",
            tags: ["t1"],
          },
        },
      },
      {
        operationId: "op-sp-min",
        baseRevision: 0,
        entity: {
          kind: "saved-post",
          key: '["saved-post","s2"]',
          statusId: "s2",
          value: {
            statusId: "s2",
            permalink: null,
            author: { screenName: "b" },
            media: [],
            capturedAt: 101,
            note: "",
            tags: [],
          },
        },
      },
      {
        operationId: "op-sp-null",
        baseRevision: 0,
        entity: {
          kind: "saved-post",
          key: '["saved-post","s3"]',
          statusId: "s3",
          value: null,
        },
      },
      {
        operationId: "op-fm-live",
        baseRevision: 0,
        entity: {
          kind: "folder-membership",
          key: '["folder-membership","f1","s1"]',
          folderId: "f1",
          statusId: "s1",
          value: { folderId: "f1", statusId: "s1", addedAt: 102 },
        },
      },
      {
        operationId: "op-fm-null",
        baseRevision: 0,
        entity: {
          kind: "folder-membership",
          key: '["folder-membership","f1","s2"]',
          folderId: "f1",
          statusId: "s2",
          value: null,
        },
      },
      {
        operationId: "op-be-live",
        baseRevision: 0,
        entity: {
          kind: "bookmark-evidence",
          key: '["bookmark-evidence","s1","x1"]',
          statusId: "s1",
          xAccountId: "x1",
          value: { statusId: "s1", xAccountId: "x1", outcome: "confirmed", observedAt: 103 },
        },
      },
      {
        operationId: "op-be-null",
        baseRevision: 0,
        entity: {
          kind: "bookmark-evidence",
          key: '["bookmark-evidence","s2","x1"]',
          statusId: "s2",
          xAccountId: "x1",
          value: null,
        },
      },
    ];

    const calls: ConvexReplicaCalls = {
      mutation: vi.fn(async () => ({
        results: [
          { status: "accepted", revision: 1 },
          { status: "conflict", revision: 0 },
          { status: "accepted", revision: 2, unchanged: true },
          { status: "accepted", revision: 3 },
          { status: "accepted", revision: 4 },
          { status: "accepted", revision: 5 },
          { status: "accepted", revision: 6 },
          { status: "accepted", revision: 7 },
          { status: "accepted", revision: 8 },
        ],
      })),
      query: vi.fn(async () => ({
        cursor: 9,
        done: true,
        changes: [
          {
            operationId: "op-f-full",
            baseRevision: 1,
            atomicGroupId: "grp-1",
            atomicGroupSize: 2,
            revision: 1,
            entity: {
              kind: "folder",
              folderId: "f1",
              value: {
                name: "F1",
                sortIndex: 0,
                createdAt: 10,
                updatedAt: 20,
                deletedAt: 30,
              },
            },
          },
          {
            operationId: "op-f-null",
            revision: 2,
            entity: { kind: "folder", folderId: "f2", value: null },
          },
          {
            operationId: "op-sp-full",
            baseRevision: 2,
            revision: 3,
            entity: {
              kind: "saved-post",
              statusId: "s1",
              value: {
                permalink: "https://x.com/a/status/1",
                author: { screenName: "a", userId: "u1" },
                text: "hello",
                media: [{ kind: "photo", url: "https://x.com/p.jpg" }, { kind: "video" }],
                postedAt: "2026-08-01",
                capturedAt: 100,
                note: "note",
                tags: ["t1"],
              },
            },
          },
          {
            operationId: "op-sp-min",
            revision: 4,
            entity: {
              kind: "saved-post",
              statusId: "s2",
              value: {
                author: { screenName: "b" },
                capturedAt: 101,
              },
            },
          },
          {
            operationId: "op-sp-null",
            revision: 5,
            entity: { kind: "saved-post", statusId: "s3", value: null },
          },
          {
            operationId: "op-fm-live",
            revision: 6,
            entity: {
              kind: "folder-membership",
              folderId: "f1",
              statusId: "s1",
              value: { addedAt: 102 },
            },
          },
          {
            operationId: "op-fm-null",
            revision: 7,
            entity: {
              kind: "folder-membership",
              folderId: "f1",
              statusId: "s2",
              value: null,
            },
          },
          {
            operationId: "op-be-live",
            revision: 8,
            entity: {
              kind: "bookmark-evidence",
              statusId: "s1",
              xAccountId: "x1",
              value: { outcome: "confirmed", observedAt: 103 },
            },
          },
          {
            operationId: "op-be-null",
            revision: 9,
            entity: {
              kind: "bookmark-evidence",
              statusId: "s2",
              xAccountId: "x1",
              value: null,
            },
          },
        ],
      })),
    };

    const replica = new ConvexFolderReplica(calls, api, "device-key");
    const pushRes = await replica.push(mutations);
    expect(pushRes.results[0]).toEqual({
      operationId: "op-f-full",
      status: "accepted",
      revision: 1,
    });
    expect(pushRes.results[1]).toEqual({
      operationId: "op-f-null",
      status: "conflict",
      revision: 0,
    });
    expect(pushRes.results[2]).toEqual({
      operationId: "op-sp-full",
      status: "accepted",
      revision: 2,
      unchanged: true,
    });

    const pulled = await replica.pull({ cursor: 0, limit: 10 });
    expect(pulled.changes).toHaveLength(9);
    expect(pulled.changes.map((c) => c.entity)).toEqual(mutations.map((m) => m.entity));
    expect(pulled.changes[1]?.baseRevision).toBe(0);
    expect(pulled.changes[0]?.atomicGroupId).toBe("grp-1");

    const bareReplica = new ConvexFolderReplica(
      {
        mutation: vi.fn(async () => ({ results: [{ status: "accepted", revision: 1 }] })),
        query: vi.fn(),
      },
      api,
      "device-key",
    );
    await bareReplica.push([
      {
        operationId: "op-sp-bare",
        baseRevision: 0,
        entity: {
          kind: "saved-post",
          key: '["saved-post","s4"]',
          statusId: "s4",
          value: {
            statusId: "s4",
            permalink: null,
            media: [],
            capturedAt: 105,
            note: "",
            tags: [],
          },
        },
      },
    ]);
  });

  it("rejects every malformed push and pull response shape", async () => {
    const pushCases: unknown[] = [
      null,
      {},
      { results: "bad" },
      { results: [] },
      { results: [null] },
      { results: [{ status: "other", revision: 1 }] },
      { results: [{ status: "accepted", revision: -1 }] },
      { results: [{ status: "accepted", revision: 1, unchanged: false }] },
    ];
    for (const payload of pushCases) {
      const replica = new ConvexFolderReplica(
        { mutation: vi.fn(async () => payload), query: vi.fn() },
        api,
        "device-key",
      );
      await expect(replica.push([mutation])).rejects.toThrow(
        "Invalid Convex Folder replica push response.",
      );
    }

    const pullCases: unknown[] = [
      null,
      {},
      { changes: [], cursor: -1, done: true },
      { changes: [], cursor: 0, done: "yes" },
      { changes: [null], cursor: 1, done: true },
      {
        changes: [
          { operationId: "o", revision: 0, entity: { kind: "folder", folderId: "f", value: null } },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            baseRevision: -1,
            revision: 1,
            entity: { kind: "folder", folderId: "f", value: null },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            atomicGroupId: "g1",
            entity: { kind: "folder", folderId: "f", value: null },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            atomicGroupId: "g1",
            atomicGroupSize: 1,
            entity: { kind: "folder", folderId: "f", value: null },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [{ operationId: "o", revision: 1, entity: "bad" }],
        cursor: 1,
        done: true,
      },
      {
        changes: [{ operationId: "o", revision: 1, entity: { kind: "unknown" } }],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "folder",
              folderId: "f",
              value: { name: 1, sortIndex: 0, createdAt: 1 },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "folder",
              folderId: "f",
              value: { name: "F", sortIndex: 0, createdAt: 1, deletedAt: "bad" },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: { kind: "saved-post", value: null },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: { kind: "saved-post", statusId: "s", value: "bad" },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, permalink: 123 },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, media: "bad" },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, media: [{ kind: "audio" }] },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, note: 123 },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, tags: [123] },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, author: { screenName: "" } },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, author: { screenName: "a", userId: "" } },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, text: 123 },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "saved-post",
              statusId: "s",
              value: { capturedAt: 1, postedAt: 123 },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: { kind: "folder-membership", folderId: "f", value: null },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "folder-membership",
              folderId: "f",
              statusId: "s",
              value: { addedAt: -1 },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: { kind: "bookmark-evidence", statusId: "s", value: null },
          },
        ],
        cursor: 1,
        done: true,
      },
      {
        changes: [
          {
            operationId: "o",
            revision: 1,
            entity: {
              kind: "bookmark-evidence",
              statusId: "s",
              xAccountId: "x",
              value: { outcome: "bad", observedAt: 1 },
            },
          },
        ],
        cursor: 1,
        done: true,
      },
    ];
    for (const payload of pullCases) {
      const replica = new ConvexFolderReplica(
        { mutation: vi.fn(), query: vi.fn(async () => payload) },
        api,
        "device-key",
      );
      await expect(replica.pull({ cursor: 0, limit: 10 })).rejects.toThrow(
        "Invalid Convex Folder replica pull response.",
      );
    }
  });
});

describe("buildConvexFolderReplica", () => {
  it("delegates push and pull through ConvexHttpClient", async () => {
    const mutationSpy = vi
      .spyOn(ConvexHttpClient.prototype, "mutation")
      .mockResolvedValue({ results: [{ status: "accepted", revision: 1 }] });
    const querySpy = vi
      .spyOn(ConvexHttpClient.prototype, "query")
      .mockResolvedValue({ changes: [], cursor: 1, done: true });

    const remote = buildConvexFolderReplica({
      url: "https://example.convex.cloud",
      deviceKey: "key-1",
    });

    await expect(remote.push([mutation])).resolves.toEqual({
      results: [{ operationId: mutation.operationId, status: "accepted", revision: 1 }],
    });
    await expect(remote.pull({ cursor: 0, limit: 10 })).resolves.toEqual({
      changes: [],
      cursor: 1,
      done: true,
    });
    expect(mutationSpy).toHaveBeenCalledTimes(1);
    expect(querySpy).toHaveBeenCalledTimes(1);
    mutationSpy.mockRestore();
    querySpy.mockRestore();
  });
});

describe("boundedReplicaCalls", () => {
  it("fails a hung call as offline instead of letting the worker die waiting", async () => {
    const calls: ConvexReplicaCalls = {
      mutation: vi.fn(() => new Promise(() => {})),
      query: vi.fn(() => new Promise(() => {})),
    };
    const bounded = boundedReplicaCalls(calls, 5);

    await expect(bounded.mutation(api.push, {})).rejects.toThrow(
      "Convex Folder replica did not answer in time.",
    );
    await expect(bounded.mutation(api.push, {})).rejects.toBeInstanceOf(TypeError);
    await expect(bounded.query(api.pull, {})).rejects.toThrow(
      "Convex Folder replica did not answer in time.",
    );
  });

  it("passes through a settled answer and a settled failure unchanged", async () => {
    const answer = { changes: [], cursor: 0, done: true };
    const failure = new Error("Unauthorized: invalid device key");
    const calls: ConvexReplicaCalls = {
      mutation: vi.fn(async () => {
        throw failure;
      }),
      query: vi.fn(async () => answer),
    };
    const bounded = boundedReplicaCalls(calls, 5_000);

    await expect(bounded.query(api.pull, {})).resolves.toBe(answer);
    await expect(bounded.mutation(api.push, {})).rejects.toBe(failure);
  });
});
