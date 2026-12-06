/// <reference types="bun" />
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { convexTest } from "convex-test";

import { api } from "./_generated/api";
import { MAX_REPLICA_MUTATIONS } from "./folderReplica";
import schema from "./schema";

declare const process: { env: Record<string, string | undefined> };
declare global {
  interface ImportMeta {
    glob: (pattern: string) => Record<string, () => Promise<unknown>>;
  }
}

const DEVICE_KEY = "replica-test-device-key";
const modules = import.meta.glob("./**/*.*s");

function folderValue(
  folderId: string,
  name = "Inbox",
): {
  folderId: string;
  name: string;
  sortIndex: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
} {
  return {
    folderId,
    name,
    sortIndex: 0,
    createdAt: 10,
    updatedAt: 10,
    deletedAt: null,
  };
}

function folderEntity(folderId: string, value = folderValue(folderId)) {
  return {
    kind: "folder" as const,
    key: JSON.stringify(["folder", folderId]),
    folderId,
    value,
  };
}

function savedPostEntity(statusId: string) {
  return {
    kind: "saved-post" as const,
    key: JSON.stringify(["saved-post", statusId]),
    statusId,
    value: {
      statusId,
      permalink: "https://x.example/post/1",
      author: { screenName: "author", userId: "author-1" },
      text: "durable capture",
      media: [],
      capturedAt: 11,
      note: "",
      tags: [],
    },
  };
}

beforeEach(() => {
  process.env.LASSO_DEVICE_KEY = DEVICE_KEY;
});

afterEach(() => {
  delete process.env.LASSO_DEVICE_KEY;
});

describe("Folder replica", () => {
  test("rejects an invalid device key before writing replica data", async () => {
    const t = convexTest(schema, modules);

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: "wrong-key",
        mutations: [
          {
            operationId: "op-1",
            baseRevision: 0,
            entity: folderEntity("folder-1"),
          },
        ],
      }),
    ).rejects.toThrow("Unauthorized: invalid device key");

    await expect(
      t.query(api.folderReplica.pull, {
        deviceKey: "wrong-key",
        cursor: 0,
        limit: 1,
      }),
    ).rejects.toThrow("Unauthorized: invalid device key");

    await expect(
      t.run(async (ctx) => ({
        entities: await ctx.db.query("folderReplicaEntities").collect(),
        changes: await ctx.db.query("folderReplicaChanges").collect(),
        receipts: await ctx.db.query("folderReplicaReceipts").collect(),
      })),
    ).resolves.toEqual({ entities: [], changes: [], receipts: [] });
  });

  test("deduplicates an operationId and returns its original receipt", async () => {
    const t = convexTest(schema, modules);
    const replicaMutation = {
      operationId: "folder-create",
      baseRevision: 0,
      entity: folderEntity("folder-1"),
    };

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [replicaMutation],
      }),
    ).resolves.toEqual({
      results: [{ status: "accepted", revision: 1 }],
    });
    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [replicaMutation],
      }),
    ).resolves.toEqual({
      results: [{ status: "accepted", revision: 1 }],
    });

    await expect(
      t.query(api.folderReplica.pull, {
        deviceKey: DEVICE_KEY,
        cursor: 0,
        limit: 10,
      }),
    ).resolves.toMatchObject({
      cursor: 1,
      done: true,
      changes: [{ operationId: "folder-create", revision: 1 }],
    });
    await expect(
      t.run((ctx) => ctx.db.query("folderReplicaReceipts").collect()),
    ).resolves.toHaveLength(1);
  });

  test("hydrates the complete ordered change stream through bounded pages", async () => {
    const t = convexTest(schema, modules);
    const folderId = "folder-1";
    const statusId = "status-1";
    const changes = [
      {
        operationId: "folder",
        baseRevision: 0,
        entity: folderEntity(folderId),
      },
      {
        operationId: "post",
        baseRevision: 0,
        entity: savedPostEntity(statusId),
      },
      {
        operationId: "membership",
        baseRevision: 0,
        entity: {
          kind: "folder-membership" as const,
          key: JSON.stringify(["folder-membership", folderId, statusId]),
          folderId,
          statusId,
          value: { folderId, statusId, addedAt: 12 },
        },
      },
      {
        operationId: "evidence",
        baseRevision: 0,
        entity: {
          kind: "bookmark-evidence" as const,
          key: JSON.stringify(["bookmark-evidence", statusId, "x-account-1"]),
          statusId,
          xAccountId: "x-account-1",
          value: {
            statusId,
            xAccountId: "x-account-1",
            outcome: "confirmed" as const,
            observedAt: 13,
          },
        },
      },
    ];

    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: changes,
    });

    const first = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: 0,
      limit: 2,
    });
    expect(first).toMatchObject({ cursor: 2, done: false });
    expect(first.changes.map((change) => change.revision)).toEqual([1, 2]);

    const second = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: first.cursor,
      limit: 2,
    });
    expect(second).toMatchObject({ cursor: 4, done: true });
    expect(second.changes.map((change) => change.revision)).toEqual([3, 4]);
    expect([...first.changes, ...second.changes].map((change) => change.entity.kind)).toEqual(
      changes.map((change) => change.entity.kind),
    );
    await expect(
      t.query(api.folderReplica.pull, {
        deviceKey: DEVICE_KEY,
        cursor: second.cursor,
        limit: 2,
      }),
    ).resolves.toEqual({ changes: [], cursor: 4, done: true });
  });

  test("never splits an atomic Folder reorder at a pull page boundary", async () => {
    const t = convexTest(schema, modules);
    const folderIds = Array.from({ length: 101 }, (_, index) => `folder-${index}`);
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: folderIds.map((folderId, index) => ({
        operationId: `create-${index}`,
        baseRevision: 0,
        entity: folderEntity(folderId, folderValue(folderId, `Folder ${index}`)),
      })),
    });
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: folderIds.map((folderId, index) => ({
        operationId: `reorder-${index}`,
        baseRevision: index + 1,
        atomicGroupId: "reorder-101",
        atomicGroupSize: folderIds.length,
        entity: folderEntity(
          folderId,
          index === folderIds.length - 1
            ? folderValue(folderId, `Folder ${index}`)
            : {
                ...folderValue(folderId, `Folder ${index}`),
                sortIndex: folderIds.length - index - 1,
                updatedAt: 11,
              },
        ),
      })),
    });
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "after-reorder",
          baseRevision: 0,
          entity: savedPostEntity("status-after-reorder"),
        },
      ],
    });

    const creations = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: 0,
      limit: 101,
    });
    const reorder = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: creations.cursor,
      limit: 100,
    });

    expect(reorder.changes).toHaveLength(101);
    expect(new Set(reorder.changes.map((change) => change.atomicGroupId))).toEqual(
      new Set(["reorder-101"]),
    );
    expect(reorder).toMatchObject({ cursor: 202, done: false });
    await expect(
      t.query(api.folderReplica.pull, {
        deviceKey: DEVICE_KEY,
        cursor: reorder.cursor,
        limit: 100,
      }),
    ).resolves.toMatchObject({
      cursor: 203,
      done: true,
      changes: [{ operationId: "after-reorder" }],
    });
  });

  test("treats duplicate live Folder membership additions as an idempotent union", async () => {
    const t = convexTest(schema, modules);
    const folderId = "folder-1";
    const statusId = "status-1";
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "folder",
          baseRevision: 0,
          entity: folderEntity(folderId),
        },
        {
          operationId: "post",
          baseRevision: 0,
          entity: savedPostEntity(statusId),
        },
      ],
    });
    const membership = (operationId: string, addedAt: number) => ({
      operationId,
      baseRevision: 0,
      entity: {
        kind: "folder-membership" as const,
        key: JSON.stringify(["folder-membership", folderId, statusId]),
        folderId,
        statusId,
        value: { folderId, statusId, addedAt },
      },
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [membership("membership-a", 12)],
      }),
    ).resolves.toEqual({
      results: [{ status: "accepted", revision: 3 }],
    });
    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [membership("membership-b", 20)],
      }),
    ).resolves.toEqual({
      results: [{ status: "accepted", revision: 3, unchanged: true }],
    });
    const page = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: 0,
      limit: 10,
    });
    expect(
      page.changes
        .filter((change) => change.entity.kind === "folder-membership")
        .map(({ operationId, revision }) => ({ operationId, revision })),
    ).toEqual([{ operationId: "membership-a", revision: 3 }]);
  });

  test("rejects a Folder name beyond the local 100-code-point protocol limit", async () => {
    const t = convexTest(schema, modules);
    const folderId = "folder-too-long";

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "overlong-folder",
            baseRevision: 0,
            entity: folderEntity(folderId, folderValue(folderId, "a".repeat(101))),
          },
        ],
      }),
    ).rejects.toThrow("folder.name exceeds 100-code-point limit");
    await expect(t.run((ctx) => ctx.db.query("folderReplicaEntities").collect())).resolves.toEqual(
      [],
    );
  });

  test("keeps a tombstone and rejects stale resurrection", async () => {
    const t = convexTest(schema, modules);
    const folderId = "folder-1";

    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "create",
          baseRevision: 0,
          entity: folderEntity(folderId),
        },
      ],
    });
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "delete",
          baseRevision: 1,
          entity: {
            kind: "folder",
            key: JSON.stringify(["folder", folderId]),
            folderId,
            value: null,
          },
        },
      ],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "stale-recreate",
            baseRevision: 0,
            entity: folderEntity(folderId),
          },
        ],
      }),
    ).resolves.toEqual({
      results: [{ status: "conflict", revision: 2 }],
    });

    await expect(
      t.query(api.folderReplica.pull, {
        deviceKey: DEVICE_KEY,
        cursor: 0,
        limit: 10,
      }),
    ).resolves.toMatchObject({
      cursor: 2,
      done: true,
      changes: [
        {
          operationId: "delete",
          baseRevision: 1,
          revision: 2,
          entity: { kind: "folder", folderId, value: null },
        },
      ],
    });
  });

  test("rejects foreign-key mismatches and future revisions before a partial batch writes", async () => {
    const t = convexTest(schema, modules);
    const folderId = "folder-1";
    const statusId = "status-1";

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "valid",
            baseRevision: 0,
            entity: folderEntity(folderId),
          },
          {
            operationId: "invalid-membership",
            baseRevision: 0,
            entity: {
              kind: "folder-membership",
              key: JSON.stringify(["folder-membership", folderId, statusId]),
              folderId,
              statusId,
              value: { folderId, statusId: "other-status", addedAt: 12 },
            },
          },
        ],
      }),
    ).rejects.toThrow("folder-membership value does not match foreign keys");
    await expect(t.run((ctx) => ctx.db.query("folderReplicaEntities").collect())).resolves.toEqual(
      [],
    );
    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "orphan-membership",
            baseRevision: 0,
            entity: {
              kind: "folder-membership",
              key: JSON.stringify(["folder-membership", folderId, statusId]),
              folderId,
              statusId,
              value: { folderId, statusId, addedAt: 12 },
            },
          },
        ],
      }),
    ).rejects.toThrow("folder-membership Folder references a missing or tombstoned record");
    await expect(t.run((ctx) => ctx.db.query("folderReplicaEntities").collect())).resolves.toEqual(
      [],
    );
    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "orphan-evidence",
            baseRevision: 0,
            entity: {
              kind: "bookmark-evidence",
              key: JSON.stringify(["bookmark-evidence", statusId, "x-account-1"]),
              statusId,
              xAccountId: "x-account-1",
              value: {
                statusId,
                xAccountId: "x-account-1",
                outcome: "confirmed",
                observedAt: 12,
              },
            },
          },
        ],
      }),
    ).rejects.toThrow("bookmark-evidence Saved Post references a missing or tombstoned record");
    await expect(t.run((ctx) => ctx.db.query("folderReplicaEntities").collect())).resolves.toEqual(
      [],
    );

    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "create",
          baseRevision: 0,
          entity: folderEntity(folderId),
        },
      ],
    });
    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "independent",
            baseRevision: 0,
            entity: folderEntity("folder-2"),
          },
          {
            operationId: "future",
            baseRevision: 2,
            entity: folderEntity(folderId, {
              ...folderValue(folderId),
              updatedAt: 11,
            }),
          },
        ],
      }),
    ).rejects.toThrow("baseRevision is ahead of the entity revision");
    const after = await t.run(async (ctx) => ({
      entities: await ctx.db.query("folderReplicaEntities").collect(),
      changes: await ctx.db.query("folderReplicaChanges").collect(),
    }));
    expect(after.entities).toHaveLength(1);
    expect(after.entities[0]).toMatchObject({ revision: 1 });
    expect(after.changes).toHaveLength(1);
  });
  test("merges only richer Saved Post capture and keeps the newest bookmark observation", async () => {
    const t = convexTest(schema, modules);
    const statusId = "status-1";
    const initialPost = savedPostEntity(statusId);
    const evidence = {
      kind: "bookmark-evidence" as const,
      key: JSON.stringify(["bookmark-evidence", statusId, "x-account-1"]),
      statusId,
      xAccountId: "x-account-1",
      value: {
        statusId,
        xAccountId: "x-account-1",
        outcome: "confirmed" as const,
        observedAt: 13,
      },
    };

    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        { operationId: "post-create", baseRevision: 0, entity: initialPost },
        { operationId: "evidence-create", baseRevision: 0, entity: evidence },
      ],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "post-enrich",
            baseRevision: 0,
            entity: {
              ...initialPost,
              value: {
                ...initialPost.value,
                media: [{ kind: "photo" as const, url: "https://x.example/photo/1" }],
              },
            },
          },
          {
            operationId: "evidence-newer",
            baseRevision: 0,
            entity: {
              ...evidence,
              value: { ...evidence.value, observedAt: 14 },
            },
          },
        ],
      }),
    ).resolves.toEqual({
      results: [
        { status: "accepted", revision: 3 },
        { status: "accepted", revision: 4 },
      ],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "post-stale-note",
            baseRevision: 1,
            entity: {
              ...initialPost,
              value: { ...initialPost.value, note: "stale edit" },
            },
          },
          {
            operationId: "evidence-older",
            baseRevision: 0,
            entity: {
              ...evidence,
              value: { ...evidence.value, observedAt: 12 },
            },
          },
        ],
      }),
    ).resolves.toEqual({
      results: [
        { status: "conflict", revision: 3 },
        { status: "accepted", revision: 4, unchanged: true },
      ],
    });

    const state = await t.run(async (ctx) => ({
      post: await ctx.db
        .query("folderReplicaEntities")
        .withIndex("by_key", (q) => q.eq("key", initialPost.key))
        .unique(),
      evidence: await ctx.db
        .query("folderReplicaEntities")
        .withIndex("by_key", (q) => q.eq("key", evidence.key))
        .unique(),
    }));
    expect(state.post?.entity).toMatchObject({
      kind: "saved-post",
      value: { media: [{ kind: "photo", url: "https://x.example/photo/1" }] },
    });
    expect(state.evidence?.entity).toMatchObject({
      kind: "bookmark-evidence",
      value: { observedAt: 14 },
    });
  });

  test("stores only account-free collection state and bookmark evidence", async () => {
    const t = convexTest(schema, modules);
    const folderId = "folder-1";
    const statusId = "status-1";

    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "folder",
          baseRevision: 0,
          entity: folderEntity(folderId),
        },
        {
          operationId: "post",
          baseRevision: 0,
          entity: savedPostEntity(statusId),
        },
        {
          operationId: "membership",
          baseRevision: 0,
          entity: {
            kind: "folder-membership" as const,
            key: JSON.stringify(["folder-membership", folderId, statusId]),
            folderId,
            statusId,
            value: { folderId, statusId, addedAt: 12 },
          },
        },
        {
          operationId: "evidence",
          baseRevision: 0,
          entity: {
            kind: "bookmark-evidence" as const,
            key: JSON.stringify(["bookmark-evidence", statusId, "x-account-1"]),
            statusId,
            xAccountId: "x-account-1",
            value: {
              statusId,
              xAccountId: "x-account-1",
              outcome: "confirmed" as const,
              observedAt: 13,
            },
          },
        },
      ],
    });

    const rows = await t.run(async (ctx) => ({
      accounts: await ctx.db.query("accounts").collect(),
      lists: await ctx.db.query("lists").collect(),
      members: await ctx.db.query("members").collect(),
      events: await ctx.db.query("events").collect(),
      entities: await ctx.db.query("folderReplicaEntities").collect(),
    }));
    expect(rows.accounts).toEqual([]);
    expect(rows.lists).toEqual([]);
    expect(rows.members).toEqual([]);
    expect(rows.events).toEqual([]);
    expect(rows.entities).toHaveLength(4);
    expect(JSON.stringify(rows.entities)).not.toContain(DEVICE_KEY);
    for (const row of rows.entities) {
      if (row.entity.kind !== "bookmark-evidence") {
        expect(JSON.stringify(row.entity)).not.toContain("xAccountId");
      }
    }
  });

  test("rejects membership into a soft-deleted Folder before writing", async () => {
    const t = convexTest(schema, modules);
    const folderId = "folder-1";
    const statusId = "status-1";
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "folder-create",
          baseRevision: 0,
          entity: folderEntity(folderId),
        },
        {
          operationId: "post-create",
          baseRevision: 0,
          entity: savedPostEntity(statusId),
        },
      ],
    });
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "folder-soft-delete",
          baseRevision: 1,
          entity: folderEntity(folderId, {
            ...folderValue(folderId),
            deletedAt: 12,
          }),
        },
      ],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "soft-deleted-membership",
            baseRevision: 0,
            entity: {
              kind: "folder-membership",
              key: JSON.stringify(["folder-membership", folderId, statusId]),
              folderId,
              statusId,
              value: { folderId, statusId, addedAt: 13 },
            },
          },
        ],
      }),
    ).rejects.toThrow("folder-membership Folder references a missing or tombstoned record");
    await expect(
      t.run((ctx) => ctx.db.query("folderReplicaChanges").collect()),
    ).resolves.toHaveLength(3);
  });

  test("rejects every stale atomic Folder reorder without a partial sort update", async () => {
    const t = convexTest(schema, modules);
    const firstId = "folder-a";
    const secondId = "folder-b";
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "create-a",
          baseRevision: 0,
          entity: folderEntity(firstId, folderValue(firstId, "A")),
        },
        {
          operationId: "create-b",
          baseRevision: 0,
          entity: folderEntity(secondId, folderValue(secondId, "B")),
        },
      ],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "reorder-a",
            baseRevision: 1,
            atomicGroupId: "reorder-1",
            atomicGroupSize: 2,
            entity: folderEntity(firstId, {
              ...folderValue(firstId, "A"),
              sortIndex: 1,
              updatedAt: 11,
            }),
          },
          {
            operationId: "reorder-b-stale",
            baseRevision: 1,
            atomicGroupId: "reorder-1",
            atomicGroupSize: 2,
            entity: folderEntity(secondId, {
              ...folderValue(secondId, "B"),
              sortIndex: 0,
              updatedAt: 11,
            }),
          },
        ],
      }),
    ).resolves.toEqual({
      results: [
        { status: "conflict", revision: 1 },
        { status: "conflict", revision: 2 },
      ],
    });

    const folders = await t.run((ctx) => ctx.db.query("folderReplicaEntities").collect());
    expect(
      folders.find((row) => row.entity.kind === "folder" && row.entity.folderId === firstId)
        ?.entity,
    ).toMatchObject({ value: { sortIndex: 0 } });
    expect(
      folders.find((row) => row.entity.kind === "folder" && row.entity.folderId === secondId)
        ?.entity,
    ).toMatchObject({ value: { sortIndex: 0 } });
    await expect(
      t.run((ctx) => ctx.db.query("folderReplicaChanges").collect()),
    ).resolves.toHaveLength(2);
  });

  test("returns revision zero as a conflict receipt for a new Folder in a rejected reorder", async () => {
    const t = convexTest(schema, modules);
    const existingId = "folder-existing";
    const newId = "folder-new";
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "create-existing",
          baseRevision: 0,
          entity: folderEntity(existingId, folderValue(existingId, "Existing")),
        },
      ],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "stale-existing",
            baseRevision: 0,
            atomicGroupId: "rejected-reorder",
            atomicGroupSize: 2,
            entity: folderEntity(existingId, {
              ...folderValue(existingId, "Existing"),
              sortIndex: 1,
              updatedAt: 11,
            }),
          },
          {
            operationId: "new-in-reorder",
            baseRevision: 0,
            atomicGroupId: "rejected-reorder",
            atomicGroupSize: 2,
            entity: folderEntity(newId, {
              ...folderValue(newId, "New"),
              sortIndex: 0,
              updatedAt: 11,
            }),
          },
        ],
      }),
    ).resolves.toEqual({
      results: [
        { status: "conflict", revision: 1 },
        { status: "conflict", revision: 0 },
      ],
    });
    await expect(
      t.run((ctx) =>
        ctx.db
          .query("folderReplicaEntities")
          .withIndex("by_key", (q) => q.eq("key", JSON.stringify(["folder", newId])))
          .unique(),
      ),
    ).resolves.toBeNull();
  });

  test("rejects interleaved atomic group members before writing any mutation", async () => {
    const t = convexTest(schema, modules);
    const firstId = "folder-first";
    const secondId = "folder-second";

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "group-first",
            baseRevision: 0,
            atomicGroupId: "interleaved-group",
            atomicGroupSize: 2,
            entity: folderEntity(firstId, folderValue(firstId, "First")),
          },
          {
            operationId: "interleaved-post",
            baseRevision: 0,
            entity: savedPostEntity("status-between-folders"),
          },
          {
            operationId: "group-second",
            baseRevision: 0,
            atomicGroupId: "interleaved-group",
            atomicGroupSize: 2,
            entity: folderEntity(secondId, folderValue(secondId, "Second")),
          },
        ],
      }),
    ).rejects.toThrow("atomic group members must be contiguous");
    await expect(t.run((ctx) => ctx.db.query("folderReplicaEntities").collect())).resolves.toEqual(
      [],
    );
  });

  test("rejects an over-capacity batch before writing any mutation", async () => {
    const t = convexTest(schema, modules);
    const mutations = Array.from({ length: MAX_REPLICA_MUTATIONS + 1 }, (_, index) => ({
      operationId: `op-${index}`,
      baseRevision: 0,
      entity: folderEntity(`folder-${index}`),
    }));

    await expect(
      t.mutation(api.folderReplica.push, { deviceKey: DEVICE_KEY, mutations }),
    ).rejects.toThrow(`at most ${MAX_REPLICA_MUTATIONS} mutations`);
    await expect(
      t.run(async (ctx) => ({
        entities: await ctx.db.query("folderReplicaEntities").collect(),
        changes: await ctx.db.query("folderReplicaChanges").collect(),
        receipts: await ctx.db.query("folderReplicaReceipts").collect(),
      })),
    ).resolves.toEqual({ entities: [], changes: [], receipts: [] });
  });

  test("round-trips compact wire payloads across all entity kinds, tombstones, and retries", async () => {
    const t = convexTest(schema, modules);
    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "compact-folder",
            entity: {
              kind: "folder",
              folderId: "f1",
              value: { name: "Inbox", sortIndex: 0, createdAt: 10 },
            },
          },
          {
            operationId: "compact-post",
            entity: {
              kind: "saved-post",
              statusId: "s1",
              value: { capturedAt: 11 },
            },
          },
          {
            operationId: "compact-membership",
            entity: {
              kind: "folder-membership",
              folderId: "f1",
              statusId: "s1",
              value: { addedAt: 12 },
            },
          },
          {
            operationId: "compact-evidence",
            entity: {
              kind: "bookmark-evidence",
              statusId: "s1",
              xAccountId: "a1",
              value: { outcome: "skipped", observedAt: 13 },
            },
          },
        ],
      }),
    ).resolves.toEqual({
      results: [
        { status: "accepted", revision: 1 },
        { status: "accepted", revision: 2 },
        { status: "accepted", revision: 3 },
        { status: "accepted", revision: 4 },
      ],
    });

    await expect(
      t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor: 1, limit: 1 }),
    ).resolves.toMatchObject({
      changes: [
        { operationId: "compact-post", revision: 2, entity: { value: { capturedAt: 11 } } },
      ],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "dup-membership",
            entity: {
              kind: "folder-membership",
              folderId: "f1",
              statusId: "s1",
              value: { addedAt: 99 },
            },
          },
        ],
      }),
    ).resolves.toEqual({
      results: [{ status: "accepted", revision: 3, unchanged: true }],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "dup-membership",
            entity: {
              kind: "folder-membership",
              folderId: "f1",
              statusId: "s1",
              value: { addedAt: 99 },
            },
          },
        ],
      }),
    ).resolves.toEqual({
      results: [{ status: "accepted", revision: 3, unchanged: true }],
    });

    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "rich-post",
          baseRevision: 2,
          entity: {
            kind: "saved-post",
            statusId: "s1",
            value: {
              permalink: "https://x.com/u/status/s1",
              author: { screenName: "u" },
              text: "hello",
              media: [{ kind: "video" }],
              postedAt: "2026-08-01",
              capturedAt: 11,
              note: "n1",
              tags: ["t1"],
            },
          },
        },
        {
          operationId: "del-membership",
          baseRevision: 3,
          entity: { kind: "folder-membership", folderId: "f1", statusId: "s1", value: null },
        },
        {
          operationId: "del-evidence",
          baseRevision: 4,
          entity: {
            kind: "bookmark-evidence",
            statusId: "s1",
            xAccountId: "a1",
            value: null,
          },
        },
      ],
    });
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "del-post",
          baseRevision: 5,
          entity: { kind: "saved-post", statusId: "s1", value: null },
        },
      ],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "stale-del-post",
            baseRevision: 0,
            entity: { kind: "saved-post", statusId: "s1", value: null },
          },
        ],
      }),
    ).resolves.toEqual({
      results: [{ status: "accepted", revision: 8, unchanged: true }],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "del-folder-soft",
            baseRevision: 1,
            entity: {
              kind: "folder",
              folderId: "f1",
              value: { name: "Inbox", sortIndex: 0, createdAt: 10, updatedAt: 15, deletedAt: 15 },
            },
          },
        ],
      }),
    ).resolves.toEqual({
      results: [{ status: "accepted", revision: 9 }],
    });

    await expect(
      t.mutation(api.folderReplica.push, {
        deviceKey: DEVICE_KEY,
        mutations: [
          {
            operationId: "resurrect-soft-deleted",
            baseRevision: 9,
            entity: {
              kind: "folder",
              folderId: "f1",
              value: { name: "Inbox", sortIndex: 0, createdAt: 10, updatedAt: 20 },
            },
          },
        ],
      }),
    ).resolves.toEqual({
      results: [{ status: "conflict", revision: 9 }],
    });

    const pulled = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: 0,
      limit: 20,
    });
    expect(pulled).toEqual({
      cursor: 9,
      done: true,
      changes: [
        {
          operationId: "del-membership",
          baseRevision: 3,
          revision: 6,
          entity: { kind: "folder-membership", folderId: "f1", statusId: "s1", value: null },
        },
        {
          operationId: "del-evidence",
          baseRevision: 4,
          revision: 7,
          entity: { kind: "bookmark-evidence", statusId: "s1", xAccountId: "a1", value: null },
        },
        {
          operationId: "del-post",
          baseRevision: 5,
          revision: 8,
          entity: { kind: "saved-post", statusId: "s1", value: null },
        },
        {
          operationId: "del-folder-soft",
          baseRevision: 1,
          revision: 9,
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "Inbox", sortIndex: 0, createdAt: 10, updatedAt: 15, deletedAt: 15 },
          },
        },
      ],
    });
  });

  test("compacts superseded non-atomic revisions on pull while keeping atomic groups intact", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "f1-c",
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "F1", sortIndex: 0, createdAt: 1 },
          },
        },
        {
          operationId: "f2-c",
          entity: {
            kind: "folder",
            folderId: "f2",
            value: { name: "F2", sortIndex: 1, createdAt: 1 },
          },
        },
        {
          operationId: "f3-c",
          entity: {
            kind: "folder",
            folderId: "f3",
            value: { name: "F3", sortIndex: 2, createdAt: 1 },
          },
        },
      ],
    });
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "p1-c",
          entity: {
            kind: "saved-post",
            statusId: "p1",
            value: {
              capturedAt: 2,
              permalink: "https://x.com/a/status/1",
              author: { screenName: "a", userId: "1" },
              text: "t",
              media: [{ kind: "photo", url: "https://x.com/1.jpg" }],
              postedAt: "2026-08-01",
              note: "n",
              tags: ["x"],
            },
          },
        },
        {
          operationId: "g-1",
          baseRevision: 1,
          atomicGroupId: "grp",
          atomicGroupSize: 3,
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "F1", sortIndex: 2, createdAt: 1, updatedAt: 3 },
          },
        },
        {
          operationId: "g-2",
          baseRevision: 2,
          atomicGroupId: "grp",
          atomicGroupSize: 3,
          entity: {
            kind: "folder",
            folderId: "f2",
            value: { name: "F2", sortIndex: 0, createdAt: 1, updatedAt: 3 },
          },
        },
        {
          operationId: "g-3",
          baseRevision: 3,
          atomicGroupId: "grp",
          atomicGroupSize: 3,
          entity: {
            kind: "folder",
            folderId: "f3",
            value: { name: "F3", sortIndex: 1, createdAt: 1, updatedAt: 3 },
          },
        },
      ],
    });
    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "f1-rename",
          baseRevision: 5,
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "F1-v2", sortIndex: 2, createdAt: 1, updatedAt: 4 },
          },
        },
      ],
    });

    const page1 = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: 0,
      limit: 3,
    });
    expect(page1).toEqual({ changes: [], cursor: 3, done: false });

    const page2 = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: 3,
      limit: 2,
    });
    expect(page2.cursor).toBe(7);
    expect(page2.done).toBe(false);
    expect(page2.changes.map((c) => c.operationId)).toEqual(["p1-c", "g-1", "g-2", "g-3"]);

    const page3 = await t.query(api.folderReplica.pull, {
      deviceKey: DEVICE_KEY,
      cursor: 7,
      limit: 2,
    });
    expect(page3.cursor).toBe(8);
    expect(page3.done).toBe(true);
    expect(page3.changes.map((c) => c.operationId)).toEqual(["f1-rename"]);
  });

  test("validates every push rejection, merge branch, and atomic receipt case", async () => {
    const t = convexTest(schema, modules);
    const push = (mutations: unknown[]): Promise<unknown> => {
      const result: unknown = Reflect.apply(t.mutation, t, [
        api.folderReplica.push,
        { deviceKey: DEVICE_KEY, mutations },
      ]);
      return Promise.resolve(result);
    };

    await expect(
      push([{ operationId: "", entity: { kind: "folder", folderId: "f1", value: null } }]),
    ).rejects.toThrow("operationId is empty");
    await expect(
      push([
        {
          operationId: "a".repeat(129),
          entity: { kind: "folder", folderId: "f1", value: null },
        },
      ]),
    ).rejects.toThrow("operationId exceeds 128-byte limit");
    await expect(
      push([
        {
          operationId: "neg-rev",
          baseRevision: -1,
          entity: { kind: "folder", folderId: "f1", value: null },
        },
      ]),
    ).rejects.toThrow("baseRevision must be a non-negative safe integer");
    await expect(
      push([
        {
          operationId: "huge",
          entity: {
            kind: "saved-post",
            statusId: "s1",
            value: { capturedAt: 1, text: "x".repeat(70_000) },
          },
        },
      ]),
    ).rejects.toThrow("mutation exceeds 64000-byte limit");
    await expect(
      push([
        { operationId: "dup", entity: { kind: "folder", folderId: "f1", value: null } },
        { operationId: "dup", entity: { kind: "folder", folderId: "f2", value: null } },
      ]),
    ).rejects.toThrow("duplicate operationId in batch");
    await expect(
      push([
        { operationId: "o1", entity: { kind: "folder", folderId: "f1", value: null } },
        { operationId: "o2", entity: { kind: "folder", folderId: "f1", value: null } },
      ]),
    ).rejects.toThrow("multiple mutations target the same entity");

    await expect(
      push([
        {
          operationId: "bad-f-key",
          entity: { kind: "folder", key: "wrong", folderId: "f1", value: null },
        },
      ]),
    ).rejects.toThrow("folder key does not match folderId");
    await expect(
      push([
        {
          operationId: "bad-f-id",
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { folderId: "f2", name: "n", sortIndex: 0, createdAt: 1 },
          },
        },
      ]),
    ).rejects.toThrow("folder value.folderId does not match entity folderId");
    await expect(
      push([
        {
          operationId: "bad-f-upd",
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "n", sortIndex: 0, createdAt: 10, updatedAt: 5 },
          },
        },
      ]),
    ).rejects.toThrow("folder.updatedAt precedes createdAt");
    await expect(
      push([
        {
          operationId: "bad-f-del",
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "n", sortIndex: 0, createdAt: 10, deletedAt: 5 },
          },
        },
      ]),
    ).rejects.toThrow("folder.deletedAt precedes createdAt");
    await expect(
      push([
        {
          operationId: "bad-f-time",
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "n", sortIndex: 0, createdAt: -1 },
          },
        },
      ]),
    ).rejects.toThrow("folder.createdAt must be a non-negative safe integer");

    await expect(
      push([
        {
          operationId: "bad-sp-key",
          entity: { kind: "saved-post", key: "wrong", statusId: "s1", value: null },
        },
      ]),
    ).rejects.toThrow("saved-post key does not match statusId");
    await expect(
      push([
        {
          operationId: "bad-sp-id",
          entity: {
            kind: "saved-post",
            statusId: "s1",
            value: { statusId: "s2", capturedAt: 1 },
          },
        },
      ]),
    ).rejects.toThrow("saved-post value.statusId does not match entity statusId");
    await expect(
      push([
        {
          operationId: "bad-sp-media-count",
          entity: {
            kind: "saved-post",
            statusId: "s1",
            value: {
              capturedAt: 1,
              media: Array.from({ length: 9 }, () => ({ kind: "photo" })),
            },
          },
        },
      ]),
    ).rejects.toThrow("at most 8 media items");
    await expect(
      push([
        {
          operationId: "bad-sp-media-url",
          entity: {
            kind: "saved-post",
            statusId: "s1",
            value: { capturedAt: 1, media: [{ kind: "photo", url: "" }] },
          },
        },
      ]),
    ).rejects.toThrow("saved-post.media.url is empty");
    await expect(
      push([
        {
          operationId: "bad-sp-tags-count",
          entity: {
            kind: "saved-post",
            statusId: "s1",
            value: { capturedAt: 1, tags: Array.from({ length: 33 }, (_, i) => `t${i}`) },
          },
        },
      ]),
    ).rejects.toThrow("at most 32 tags");
    await expect(
      push([
        {
          operationId: "bad-sp-tag-empty",
          entity: {
            kind: "saved-post",
            statusId: "s1",
            value: { capturedAt: 1, tags: [""] },
          },
        },
      ]),
    ).rejects.toThrow("saved-post.tags is empty");

    await expect(
      push([
        {
          operationId: "bad-fm-key",
          entity: {
            kind: "folder-membership",
            key: "wrong",
            folderId: "f1",
            statusId: "s1",
            value: null,
          },
        },
      ]),
    ).rejects.toThrow("folder-membership key does not match foreign keys");
    await expect(
      push([
        {
          operationId: "bad-be-key",
          entity: {
            kind: "bookmark-evidence",
            key: "wrong",
            statusId: "s1",
            xAccountId: "a1",
            value: null,
          },
        },
      ]),
    ).rejects.toThrow("bookmark-evidence key does not match foreign keys");
    await expect(
      push([
        {
          operationId: "bad-be-id",
          entity: {
            kind: "bookmark-evidence",
            statusId: "s1",
            xAccountId: "a1",
            value: {
              statusId: "s1",
              xAccountId: "a2",
              outcome: "confirmed",
              observedAt: 1,
            },
          },
        },
      ]),
    ).rejects.toThrow("bookmark-evidence value does not match foreign keys");

    await expect(
      push([
        {
          operationId: "ag-missing-size",
          atomicGroupId: "g1",
          entity: { kind: "folder", folderId: "f1", value: null },
        },
      ]),
    ).rejects.toThrow("atomic group id and size must be provided together");
    await expect(
      push([
        {
          operationId: "ag-small",
          atomicGroupId: "g1",
          atomicGroupSize: 1,
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "F", sortIndex: 0, createdAt: 1 },
          },
        },
      ]),
    ).rejects.toThrow("atomic groups must contain 2 to");
    await expect(
      push([
        {
          operationId: "ag-non-folder",
          atomicGroupId: "g1",
          atomicGroupSize: 2,
          entity: { kind: "saved-post", statusId: "s1", value: { capturedAt: 1 } },
        },
      ]),
    ).rejects.toThrow("atomic groups contain only live Folder upserts");
    await expect(
      push([
        {
          operationId: "ag-inc-1",
          atomicGroupId: "g1",
          atomicGroupSize: 2,
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "A", sortIndex: 0, createdAt: 1 },
          },
        },
        {
          operationId: "ag-inc-2",
          atomicGroupId: "g1",
          atomicGroupSize: 3,
          entity: {
            kind: "folder",
            folderId: "f2",
            value: { name: "B", sortIndex: 1, createdAt: 1 },
          },
        },
      ]),
    ).rejects.toThrow("atomic group size is inconsistent");
    await expect(
      push([
        {
          operationId: "ag-incomplete",
          atomicGroupId: "g1",
          atomicGroupSize: 2,
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "A", sortIndex: 0, createdAt: 1 },
          },
        },
      ]),
    ).rejects.toThrow("atomic group is incomplete");

    await expect(
      push([
        {
          operationId: "ahead-missing",
          baseRevision: 1,
          entity: { kind: "folder", folderId: "f9", value: null },
        },
      ]),
    ).rejects.toThrow("baseRevision is ahead of the entity revision");

    await push([
      {
        operationId: "m-post-init",
        entity: {
          kind: "saved-post",
          statusId: "m1",
          value: {
            capturedAt: 10,
            media: [{ kind: "photo", url: "https://x.com/1.jpg" }],
          },
        },
      },
    ]);
    await expect(
      push([
        {
          operationId: "m-post-enrich",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m1",
            value: {
              capturedAt: 5,
              permalink: "https://x.com/p/1",
              author: { screenName: "s", userId: "u1" },
              text: "txt",
              postedAt: "2026-08-01",
              media: [
                { kind: "photo", url: "https://x.com/1.jpg" },
                { kind: "photo", url: "https://x.com/2.jpg" },
              ],
            },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "accepted", revision: 2 }] });

    await expect(
      push([
        {
          operationId: "m-conflict-tags",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m1",
            value: { capturedAt: 5, tags: ["a"] },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 2 }] });
    await expect(
      push([
        {
          operationId: "m-conflict-permalink",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m1",
            value: { capturedAt: 5, permalink: "https://x.com/other" },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 2 }] });
    await expect(
      push([
        {
          operationId: "m-conflict-text",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m1",
            value: { capturedAt: 5, text: "diff" },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 2 }] });
    await expect(
      push([
        {
          operationId: "m-conflict-postedAt",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m1",
            value: { capturedAt: 5, postedAt: "other" },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 2 }] });
    await expect(
      push([
        {
          operationId: "m-conflict-author-sn",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m1",
            value: { capturedAt: 5, author: { screenName: "other" } },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 2 }] });
    await expect(
      push([
        {
          operationId: "m-conflict-author-uid",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m1",
            value: { capturedAt: 5, author: { screenName: "s", userId: "u2" } },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 2 }] });
    await expect(
      push([
        {
          operationId: "m-conflict-media",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m1",
            value: {
              capturedAt: 5,
              media: Array.from({ length: 7 }, (_, i) => ({
                kind: "photo",
                url: `https://x.com/n${i}.jpg`,
              })),
            },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 2 }] });

    await push([
      {
        operationId: "m-post-tags-init",
        entity: {
          kind: "saved-post",
          statusId: "m2",
          value: { capturedAt: 1, tags: ["a"] },
        },
      },
    ]);
    await expect(
      push([
        {
          operationId: "m-post-tags-diff",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m2",
            value: { capturedAt: 1, tags: ["b"] },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 3 }] });
    await expect(
      push([
        {
          operationId: "m-post-tags-diff",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m2",
            value: { capturedAt: 1, tags: ["b"] },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "conflict", revision: 3 }] });

    await push([
      {
        operationId: "m3-init",
        entity: { kind: "saved-post", statusId: "m3", value: { capturedAt: 10 } },
      },
    ]);
    await expect(
      push([
        {
          operationId: "m3-enrich",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m3",
            value: {
              capturedAt: 5,
              author: { screenName: "s" },
              media: [{ kind: "photo" }],
            },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "accepted", revision: 5 }] });

    const agPair = [
      {
        operationId: "ag-ok-1",
        atomicGroupId: "ag-ok",
        atomicGroupSize: 2,
        entity: {
          kind: "folder",
          folderId: "af1",
          value: { name: "AF1", sortIndex: 0, createdAt: 1 },
        },
      },
      {
        operationId: "ag-ok-2",
        atomicGroupId: "ag-ok",
        atomicGroupSize: 2,
        entity: {
          kind: "folder",
          folderId: "af2",
          value: { name: "AF2", sortIndex: 1, createdAt: 1 },
        },
      },
    ];
    await push(agPair);
    await expect(push(agPair)).resolves.toEqual({
      results: [
        { status: "accepted", revision: 6 },
        { status: "accepted", revision: 7 },
      ],
    });
    await expect(
      push([
        agPair[0],
        {
          operationId: "ag-partial-new",
          baseRevision: 7,
          atomicGroupId: "ag-ok",
          atomicGroupSize: 2,
          entity: {
            kind: "folder",
            folderId: "af2",
            value: { name: "AF2", sortIndex: 2, createdAt: 1, updatedAt: 2 },
          },
        },
      ]),
    ).resolves.toEqual({
      results: [
        { status: "accepted", revision: 6 },
        { status: "conflict", revision: 7 },
      ],
    });

    await push([
      {
        operationId: "m4-init",
        entity: { kind: "saved-post", statusId: "m4", value: { capturedAt: 10 } },
      },
    ]);
    await expect(
      push([
        {
          operationId: "m4-enrich",
          baseRevision: 0,
          entity: {
            kind: "saved-post",
            statusId: "m4",
            value: { capturedAt: 5, media: [{ kind: "photo" }] },
          },
        },
      ]),
    ).resolves.toEqual({ results: [{ status: "accepted", revision: 9 }] });
  });

  test("validates pull bounds and handles corrupt stream and missing entity fallback", async () => {
    const t = convexTest(schema, modules);
    await expect(
      t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor: 0, limit: 0 }),
    ).rejects.toThrow("limit must be between 1 and");
    await expect(
      t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor: 1, limit: 10 }),
    ).rejects.toThrow("cursor is ahead of the change stream");

    await t.mutation(api.folderReplica.push, {
      deviceKey: DEVICE_KEY,
      mutations: [
        {
          operationId: "e1",
          entity: {
            kind: "folder",
            folderId: "f1",
            value: { name: "A", sortIndex: 0, createdAt: 1 },
          },
        },
      ],
    });
    const requirePresent = <T>(value: T | null | undefined): T => {
      if (value === null || value === undefined) throw new Error("Expected record to exist");
      return value;
    };
    await t.run(async (ctx) => {
      const entity = requirePresent(await ctx.db.query("folderReplicaEntities").unique());
      await ctx.db.delete(entity._id);
    });
    await expect(
      t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor: 0, limit: 10 }),
    ).resolves.toMatchObject({
      cursor: 1,
      done: true,
      changes: [{ operationId: "e1", revision: 1 }],
    });

    await t.run(async (ctx) => {
      const change = requirePresent(await ctx.db.query("folderReplicaChanges").unique());
      await ctx.db.delete(change._id);
      const cursor = requirePresent(await ctx.db.query("folderReplicaCursors").unique());
      await ctx.db.patch(cursor._id, { revision: 4 });
      await ctx.db.insert("folderReplicaChanges", {
        revision: 1,
        operationId: "c1",
        baseRevision: 0,
        atomicGroupId: "bad-size",
        atomicGroupSize: 1,
        entity: folderEntity("bf1"),
      });
      await ctx.db.insert("folderReplicaChanges", {
        revision: 2,
        operationId: "c2",
        baseRevision: 0,
        atomicGroupId: "bad-size",
        atomicGroupSize: 1,
        entity: folderEntity("bf2"),
      });
    });
    await expect(
      t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor: 0, limit: 1 }),
    ).rejects.toThrow("invalid atomic group");

    await t.run(async (ctx) => {
      const rows = await ctx.db.query("folderReplicaChanges").collect();
      await ctx.db.patch(requirePresent(rows[0])._id, { atomicGroupSize: 2 });
      await ctx.db.patch(requirePresent(rows[1])._id, { atomicGroupSize: 3 });
    });
    await expect(
      t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor: 0, limit: 1 }),
    ).rejects.toThrow("atomic group size is inconsistent");

    await t.run(async (ctx) => {
      const rows = await ctx.db.query("folderReplicaChanges").collect();
      await ctx.db.patch(requirePresent(rows[1])._id, { atomicGroupSize: 2 });
      await ctx.db.insert("folderReplicaChanges", {
        revision: 3,
        operationId: "c3",
        baseRevision: 0,
        atomicGroupId: "bad-size",
        atomicGroupSize: 2,
        entity: folderEntity("bf3"),
      });
    });
    await expect(
      t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor: 0, limit: 2 }),
    ).rejects.toThrow("exceeds its declared size");

    await t.run(async (ctx) => {
      const rows = await ctx.db.query("folderReplicaChanges").collect();
      await ctx.db.patch(requirePresent(rows[0])._id, { atomicGroupSize: 4 });
      await ctx.db.patch(requirePresent(rows[1])._id, { atomicGroupSize: 4 });
      await ctx.db.patch(requirePresent(rows[2])._id, { atomicGroupSize: 4 });
    });
    await expect(
      t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor: 0, limit: 2 }),
    ).rejects.toThrow("incomplete or noncontiguous");
  });
});
