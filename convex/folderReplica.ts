import { getConvexSize, v } from "convex/values";

import { mutation as convexMutation, query } from "./_generated/server";
import { wirePullChangeValidator, wirePushMutationValidator } from "./folderReplicaValidators";
import { assertDeviceKey } from "./lib/auth";

/** Bounds a transaction well below Convex document, I/O, and response limits. */
export const MAX_REPLICA_MUTATIONS = 256;
export const MAX_REPLICA_PAGE_SIZE = 128;
export const MAX_REPLICA_MUTATION_BYTES = 64_000;

const MAX_OPERATION_ID_BYTES = 128;
const MAX_KEY_BYTES = 512;
const MAX_IDENTIFIER_BYTES = 256;
const MAX_FOLDER_NAME_BYTES = 400;
const MAX_FOLDER_NAME_CODE_POINTS = 100;
const MAX_POST_TEXT_BYTES = 100_000;
const MAX_NOTE_BYTES = 8_000;
const MAX_TAG_BYTES = 192;
const MAX_URL_BYTES = 8_192;
const MAX_MEDIA = 8;
const MAX_TAGS = 32;
const MAX_ATOMIC_GROUP_SIZE = 200;

const replicaResultValidator = v.object({
  status: v.union(v.literal("accepted"), v.literal("conflict")),
  revision: v.number(),
  unchanged: v.optional(v.literal(true)),
});

type WirePushSavedPostValue = {
  statusId?: string;
  permalink?: string | null;
  author?: { screenName: string; userId?: string };
  text?: string;
  media?: Array<{ kind: "photo" | "video"; url?: string }>;
  postedAt?: string;
  capturedAt: number;
  note?: string;
  tags?: string[];
};

type WirePushEntity =
  | {
      kind: "folder";
      key?: string;
      folderId: string;
      value: {
        folderId?: string;
        name: string;
        sortIndex: number;
        createdAt: number;
        updatedAt?: number;
        deletedAt?: number | null;
      } | null;
    }
  | {
      kind: "saved-post";
      key?: string;
      statusId: string;
      value: WirePushSavedPostValue | null;
    }
  | {
      kind: "folder-membership";
      key?: string;
      folderId: string;
      statusId: string;
      value: { folderId?: string; statusId?: string; addedAt: number } | null;
    }
  | {
      kind: "bookmark-evidence";
      key?: string;
      statusId: string;
      xAccountId: string;
      value: {
        statusId?: string;
        xAccountId?: string;
        outcome: "confirmed" | "failed" | "skipped";
        observedAt: number;
      } | null;
    };

type WirePushMutation = {
  operationId: string;
  baseRevision?: number;
  atomicGroupId?: string;
  atomicGroupSize?: number;
  entity: WirePushEntity;
};

type WirePullSavedPostValue = {
  permalink?: string;
  author?: { screenName: string; userId?: string };
  text?: string;
  media?: Array<{ kind: "photo" | "video"; url?: string }>;
  postedAt?: string;
  capturedAt: number;
  note?: string;
  tags?: string[];
};

type WirePullEntity =
  | {
      kind: "folder";
      folderId: string;
      value: {
        name: string;
        sortIndex: number;
        createdAt: number;
        updatedAt?: number;
        deletedAt?: number;
      } | null;
    }
  | {
      kind: "saved-post";
      statusId: string;
      value: WirePullSavedPostValue | null;
    }
  | {
      kind: "folder-membership";
      folderId: string;
      statusId: string;
      value: { addedAt: number } | null;
    }
  | {
      kind: "bookmark-evidence";
      statusId: string;
      xAccountId: string;
      value: {
        outcome: "confirmed" | "failed" | "skipped";
        observedAt: number;
      } | null;
    };

type SavedPostValue = {
  statusId: string;
  permalink: string | null;
  author?: { screenName: string; userId?: string };
  text?: string;
  media: Array<{ kind: "photo" | "video"; url?: string }>;
  postedAt?: string;
  capturedAt: number;
  note: string;
  tags: string[];
};

type ReplicaEntity =
  | {
      kind: "folder";
      key: string;
      folderId: string;
      value: {
        folderId: string;
        name: string;
        sortIndex: number;
        createdAt: number;
        updatedAt: number;
        deletedAt: number | null;
      } | null;
    }
  | {
      kind: "saved-post";
      key: string;
      statusId: string;
      value: SavedPostValue | null;
    }
  | {
      kind: "folder-membership";
      key: string;
      folderId: string;
      statusId: string;
      value: { folderId: string; statusId: string; addedAt: number } | null;
    }
  | {
      kind: "bookmark-evidence";
      key: string;
      statusId: string;
      xAccountId: string;
      value: {
        statusId: string;
        xAccountId: string;
        outcome: "confirmed" | "failed" | "skipped";
        observedAt: number;
      } | null;
    };

type ReplicaMutation = {
  operationId: string;
  baseRevision: number;
  atomicGroupId?: string;
  atomicGroupSize?: number;
  entity: ReplicaEntity;
};

function key(parts: readonly string[]): string {
  return JSON.stringify(parts);
}
function isTombstoned(entity: ReplicaEntity): boolean {
  return entity.value === null || (entity.kind === "folder" && entity.value.deletedAt !== null);
}

function assertString(field: string, value: string, maximum: number, allowEmpty = false): void {
  if (!allowEmpty && value.length === 0)
    throw new Error(`Replica data rejected: ${field} is empty`);
  if (getConvexSize(value) > maximum) {
    throw new Error(`Replica data rejected: ${field} exceeds ${maximum}-byte limit`);
  }
}

function assertCodePoints(field: string, value: string, maximum: number): void {
  let count = 0;
  for (const _point of value) {
    count += 1;
    if (count > maximum) {
      throw new Error(`Replica data rejected: ${field} exceeds ${maximum}-code-point limit`);
    }
  }
}

function assertTime(field: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Replica data rejected: ${field} must be a non-negative safe integer`);
  }
}

function assertRevision(field: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Replica data rejected: ${field} must be a non-negative safe integer`);
  }
}

function assertSavedPost(value: SavedPostValue): void {
  if (value.permalink !== null)
    assertString("saved-post.permalink", value.permalink, MAX_URL_BYTES);
  if (value.author) {
    assertString("saved-post.author.screenName", value.author.screenName, MAX_IDENTIFIER_BYTES);
    if (value.author.userId)
      assertString("saved-post.author.userId", value.author.userId, MAX_IDENTIFIER_BYTES);
  }
  if (value.text !== undefined)
    assertString("saved-post.text", value.text, MAX_POST_TEXT_BYTES, true);
  if (value.postedAt !== undefined)
    assertString("saved-post.postedAt", value.postedAt, MAX_IDENTIFIER_BYTES);
  if (value.media.length > MAX_MEDIA) {
    throw new Error(`Replica capacity exceeded: at most ${MAX_MEDIA} media items`);
  }
  for (const media of value.media) {
    if (media.url !== undefined) assertString("saved-post.media.url", media.url, MAX_URL_BYTES);
  }
  assertTime("saved-post.capturedAt", value.capturedAt);
  assertString("saved-post.note", value.note, MAX_NOTE_BYTES, true);
  if (value.tags.length > MAX_TAGS) {
    throw new Error(`Replica capacity exceeded: at most ${MAX_TAGS} tags`);
  }
  for (const tag of value.tags) assertString("saved-post.tags", tag, MAX_TAG_BYTES);
}

function hydrateEntity(wire: WirePushEntity): ReplicaEntity {
  switch (wire.kind) {
    case "folder": {
      assertString("folderId", wire.folderId, MAX_IDENTIFIER_BYTES);
      const expectedKey = key(["folder", wire.folderId]);
      if (wire.key !== undefined && wire.key !== expectedKey) {
        throw new Error("Replica data rejected: folder key does not match folderId");
      }
      if (wire.value === null) {
        return { kind: "folder", key: expectedKey, folderId: wire.folderId, value: null };
      }
      if (wire.value.folderId !== undefined && wire.value.folderId !== wire.folderId) {
        throw new Error(
          "Replica data rejected: folder value.folderId does not match entity folderId",
        );
      }
      return {
        kind: "folder",
        key: expectedKey,
        folderId: wire.folderId,
        value: {
          folderId: wire.folderId,
          name: wire.value.name,
          sortIndex: wire.value.sortIndex,
          createdAt: wire.value.createdAt,
          updatedAt: wire.value.updatedAt ?? wire.value.createdAt,
          deletedAt: wire.value.deletedAt ?? null,
        },
      };
    }
    case "saved-post": {
      assertString("statusId", wire.statusId, MAX_IDENTIFIER_BYTES);
      const expectedKey = key(["saved-post", wire.statusId]);
      if (wire.key !== undefined && wire.key !== expectedKey) {
        throw new Error("Replica data rejected: saved-post key does not match statusId");
      }
      if (wire.value === null) {
        return { kind: "saved-post", key: expectedKey, statusId: wire.statusId, value: null };
      }
      if (wire.value.statusId !== undefined && wire.value.statusId !== wire.statusId) {
        throw new Error(
          "Replica data rejected: saved-post value.statusId does not match entity statusId",
        );
      }
      return {
        kind: "saved-post",
        key: expectedKey,
        statusId: wire.statusId,
        value: {
          statusId: wire.statusId,
          permalink: wire.value.permalink ?? null,
          ...(wire.value.author !== undefined ? { author: wire.value.author } : {}),
          ...(wire.value.text !== undefined ? { text: wire.value.text } : {}),
          media: wire.value.media ?? [],
          ...(wire.value.postedAt !== undefined ? { postedAt: wire.value.postedAt } : {}),
          capturedAt: wire.value.capturedAt,
          note: wire.value.note ?? "",
          tags: wire.value.tags ?? [],
        },
      };
    }
    case "folder-membership": {
      assertString("folderId", wire.folderId, MAX_IDENTIFIER_BYTES);
      assertString("statusId", wire.statusId, MAX_IDENTIFIER_BYTES);
      const expectedKey = key(["folder-membership", wire.folderId, wire.statusId]);
      if (wire.key !== undefined && wire.key !== expectedKey) {
        throw new Error("Replica data rejected: folder-membership key does not match foreign keys");
      }
      if (wire.value === null) {
        return {
          kind: "folder-membership",
          key: expectedKey,
          folderId: wire.folderId,
          statusId: wire.statusId,
          value: null,
        };
      }
      if (
        (wire.value.folderId !== undefined && wire.value.folderId !== wire.folderId) ||
        (wire.value.statusId !== undefined && wire.value.statusId !== wire.statusId)
      ) {
        throw new Error(
          "Replica data rejected: folder-membership value does not match foreign keys",
        );
      }
      return {
        kind: "folder-membership",
        key: expectedKey,
        folderId: wire.folderId,
        statusId: wire.statusId,
        value: {
          folderId: wire.folderId,
          statusId: wire.statusId,
          addedAt: wire.value.addedAt,
        },
      };
    }
    case "bookmark-evidence": {
      assertString("statusId", wire.statusId, MAX_IDENTIFIER_BYTES);
      assertString("xAccountId", wire.xAccountId, MAX_IDENTIFIER_BYTES);
      const expectedKey = key(["bookmark-evidence", wire.statusId, wire.xAccountId]);
      if (wire.key !== undefined && wire.key !== expectedKey) {
        throw new Error("Replica data rejected: bookmark-evidence key does not match foreign keys");
      }
      if (wire.value === null) {
        return {
          kind: "bookmark-evidence",
          key: expectedKey,
          statusId: wire.statusId,
          xAccountId: wire.xAccountId,
          value: null,
        };
      }
      if (
        (wire.value.statusId !== undefined && wire.value.statusId !== wire.statusId) ||
        (wire.value.xAccountId !== undefined && wire.value.xAccountId !== wire.xAccountId)
      ) {
        throw new Error(
          "Replica data rejected: bookmark-evidence value does not match foreign keys",
        );
      }
      return {
        kind: "bookmark-evidence",
        key: expectedKey,
        statusId: wire.statusId,
        xAccountId: wire.xAccountId,
        value: {
          statusId: wire.statusId,
          xAccountId: wire.xAccountId,
          outcome: wire.value.outcome,
          observedAt: wire.value.observedAt,
        },
      };
    }
  }
}

function encodeWirePullEntity(entity: ReplicaEntity): WirePullEntity {
  switch (entity.kind) {
    case "folder":
      return {
        kind: "folder",
        folderId: entity.folderId,
        value:
          entity.value === null
            ? null
            : {
                name: entity.value.name,
                sortIndex: entity.value.sortIndex,
                createdAt: entity.value.createdAt,
                ...(entity.value.updatedAt !== entity.value.createdAt
                  ? { updatedAt: entity.value.updatedAt }
                  : {}),
                ...(entity.value.deletedAt !== null ? { deletedAt: entity.value.deletedAt } : {}),
              },
      };
    case "saved-post":
      return {
        kind: "saved-post",
        statusId: entity.statusId,
        value:
          entity.value === null
            ? null
            : {
                ...(entity.value.permalink !== null ? { permalink: entity.value.permalink } : {}),
                ...(entity.value.author !== undefined ? { author: entity.value.author } : {}),
                ...(entity.value.text !== undefined ? { text: entity.value.text } : {}),
                ...(entity.value.media.length > 0 ? { media: entity.value.media } : {}),
                ...(entity.value.postedAt !== undefined ? { postedAt: entity.value.postedAt } : {}),
                capturedAt: entity.value.capturedAt,
                ...(entity.value.note !== "" ? { note: entity.value.note } : {}),
                ...(entity.value.tags.length > 0 ? { tags: entity.value.tags } : {}),
              },
      };
    case "folder-membership":
      return {
        kind: "folder-membership",
        folderId: entity.folderId,
        statusId: entity.statusId,
        value: entity.value === null ? null : { addedAt: entity.value.addedAt },
      };
    case "bookmark-evidence":
      return {
        kind: "bookmark-evidence",
        statusId: entity.statusId,
        xAccountId: entity.xAccountId,
        value:
          entity.value === null
            ? null
            : {
                outcome: entity.value.outcome,
                observedAt: entity.value.observedAt,
              },
      };
  }
}

function assertEntity(entity: ReplicaEntity): void {
  assertString("entity.key", entity.key, MAX_KEY_BYTES);
  switch (entity.kind) {
    case "folder": {
      if (entity.value === null) return;
      assertString("folder.name", entity.value.name, MAX_FOLDER_NAME_BYTES);
      assertCodePoints("folder.name", entity.value.name, MAX_FOLDER_NAME_CODE_POINTS);
      assertRevision("folder.sortIndex", entity.value.sortIndex);
      assertTime("folder.createdAt", entity.value.createdAt);
      assertTime("folder.updatedAt", entity.value.updatedAt);
      if (entity.value.updatedAt < entity.value.createdAt) {
        throw new Error("Replica data rejected: folder.updatedAt precedes createdAt");
      }
      if (entity.value.deletedAt !== null) {
        assertTime("folder.deletedAt", entity.value.deletedAt);
        if (entity.value.deletedAt < entity.value.createdAt) {
          throw new Error("Replica data rejected: folder.deletedAt precedes createdAt");
        }
      }
      return;
    }
    case "saved-post": {
      if (entity.value !== null) assertSavedPost(entity.value);
      return;
    }
    case "folder-membership": {
      if (entity.value !== null) assertTime("folder-membership.addedAt", entity.value.addedAt);
      return;
    }
    case "bookmark-evidence": {
      if (entity.value !== null)
        assertTime("bookmark-evidence.observedAt", entity.value.observedAt);
    }
  }
}

function normalizeAndAssertBatch(rawMutations: readonly WirePushMutation[]): ReplicaMutation[] {
  if (rawMutations.length > MAX_REPLICA_MUTATIONS) {
    throw new Error(`Replica capacity exceeded: at most ${MAX_REPLICA_MUTATIONS} mutations`);
  }
  const mutations: ReplicaMutation[] = [];
  const operationIds = new Set<string>();
  const entityKeys = new Set<string>();
  const groups = new Map<string, { size: number; count: number }>();
  const closedGroups = new Set<string>();
  let activeGroupId: string | undefined;
  for (const wireMutation of rawMutations) {
    const replicaMutation: ReplicaMutation = {
      operationId: wireMutation.operationId,
      baseRevision: wireMutation.baseRevision ?? 0,
      ...(wireMutation.atomicGroupId !== undefined
        ? { atomicGroupId: wireMutation.atomicGroupId }
        : {}),
      ...(wireMutation.atomicGroupSize !== undefined
        ? { atomicGroupSize: wireMutation.atomicGroupSize }
        : {}),
      entity: hydrateEntity(wireMutation.entity),
    };
    assertString("operationId", replicaMutation.operationId, MAX_OPERATION_ID_BYTES);
    assertRevision("baseRevision", replicaMutation.baseRevision);
    if (getConvexSize(JSON.stringify(replicaMutation)) > MAX_REPLICA_MUTATION_BYTES) {
      throw new Error(
        `Replica data rejected: mutation exceeds ${MAX_REPLICA_MUTATION_BYTES}-byte limit`,
      );
    }
    assertEntity(replicaMutation.entity);
    if (operationIds.has(replicaMutation.operationId)) {
      throw new Error("Replica data rejected: duplicate operationId in batch");
    }
    if (entityKeys.has(replicaMutation.entity.key)) {
      throw new Error(
        "Replica data rejected: multiple mutations target the same entity in one batch",
      );
    }
    operationIds.add(replicaMutation.operationId);
    entityKeys.add(replicaMutation.entity.key);
    mutations.push(replicaMutation);

    if (replicaMutation.atomicGroupId !== activeGroupId) {
      if (activeGroupId !== undefined) closedGroups.add(activeGroupId);
      activeGroupId = replicaMutation.atomicGroupId;
      if (activeGroupId !== undefined && closedGroups.has(activeGroupId)) {
        throw new Error("Replica data rejected: atomic group members must be contiguous");
      }
    }

    if (
      replicaMutation.atomicGroupId === undefined &&
      replicaMutation.atomicGroupSize === undefined
    ) {
      continue;
    }
    if (
      replicaMutation.atomicGroupId === undefined ||
      replicaMutation.atomicGroupSize === undefined
    ) {
      throw new Error("Replica data rejected: atomic group id and size must be provided together");
    }
    assertString("atomicGroupId", replicaMutation.atomicGroupId, MAX_OPERATION_ID_BYTES);
    assertRevision("atomicGroupSize", replicaMutation.atomicGroupSize);
    if (
      replicaMutation.atomicGroupSize <= 1 ||
      replicaMutation.atomicGroupSize > MAX_ATOMIC_GROUP_SIZE
    ) {
      throw new Error(
        `Replica capacity exceeded: atomic groups must contain 2 to ${MAX_ATOMIC_GROUP_SIZE} Folders`,
      );
    }
    if (
      replicaMutation.entity.kind !== "folder" ||
      replicaMutation.entity.value === null ||
      replicaMutation.entity.value.deletedAt !== null
    ) {
      throw new Error("Replica data rejected: atomic groups contain only live Folder upserts");
    }
    const group = groups.get(replicaMutation.atomicGroupId);
    if (group && group.size !== replicaMutation.atomicGroupSize) {
      throw new Error("Replica data rejected: atomic group size is inconsistent");
    }
    groups.set(replicaMutation.atomicGroupId, {
      size: replicaMutation.atomicGroupSize,
      count: (group?.count ?? 0) + 1,
    });
  }
  for (const group of groups.values()) {
    if (group.count !== group.size) {
      throw new Error("Replica data rejected: atomic group is incomplete");
    }
  }
  return mutations;
}

/**
 * A stale Saved Post can add durable capture detail, but cannot overwrite note,
 * tags, or conflicting details observed by another installation.
 */
function mergeRicherSavedPost(
  current: SavedPostValue,
  incoming: SavedPostValue,
): SavedPostValue | null {
  if (
    current.note !== incoming.note ||
    current.tags.length !== incoming.tags.length ||
    current.tags.some((tag, index) => tag !== incoming.tags[index])
  ) {
    return null;
  }
  if (current.permalink && incoming.permalink && current.permalink !== incoming.permalink)
    return null;
  if (current.text && incoming.text && current.text !== incoming.text) return null;
  if (current.postedAt && incoming.postedAt && current.postedAt !== incoming.postedAt) return null;
  if (
    current.author &&
    incoming.author &&
    (current.author.screenName !== incoming.author.screenName ||
      (current.author.userId &&
        incoming.author.userId &&
        current.author.userId !== incoming.author.userId))
  ) {
    return null;
  }

  const media = [...current.media];
  for (const item of incoming.media) {
    if (!media.some((known) => known.kind === item.kind && known.url === item.url))
      media.push(item);
  }
  if (media.length > MAX_MEDIA) return null;

  const author = current.author ?? incoming.author;
  const text = current.text ?? incoming.text;
  const postedAt = current.postedAt ?? incoming.postedAt;
  const authorUserId = current.author?.userId ?? incoming.author?.userId;
  return {
    statusId: current.statusId,
    permalink: current.permalink ?? incoming.permalink,
    ...(author
      ? {
          author: {
            screenName: author.screenName,
            ...(authorUserId !== undefined ? { userId: authorUserId } : {}),
          },
        }
      : {}),
    ...(text !== undefined ? { text } : {}),
    media,
    ...(postedAt !== undefined ? { postedAt } : {}),
    capturedAt: Math.min(current.capturedAt, incoming.capturedAt),
    note: current.note,
    tags: current.tags,
  };
}

export const push = convexMutation({
  args: {
    deviceKey: v.string(),
    mutations: v.array(wirePushMutationValidator),
  },
  returns: v.object({ results: v.array(replicaResultValidator) }),
  handler: async (ctx, args) => {
    assertDeviceKey(args.deviceKey);
    const mutations = normalizeAndAssertBatch(args.mutations);

    const known = await Promise.all(
      mutations.map(async (replicaMutation) => {
        const [receipt, entity] = await Promise.all([
          ctx.db
            .query("folderReplicaReceipts")
            .withIndex("by_operationId", (q) => q.eq("operationId", replicaMutation.operationId))
            .unique(),
          ctx.db
            .query("folderReplicaEntities")
            .withIndex("by_key", (q) => q.eq("key", replicaMutation.entity.key))
            .unique(),
        ]);
        return { receipt, entity };
      }),
    );
    const mutationByKey = new Map(
      mutations.map((replicaMutation) => [replicaMutation.entity.key, replicaMutation]),
    );
    const entityByKey = new Map<string, { key: string; entity: ReplicaEntity; revision: number }>();
    for (const { entity } of known) {
      if (entity) entityByKey.set(entity.key, entity);
    }
    const referencedKeys = new Set<string>();
    for (let index = 0; index < mutations.length; index += 1) {
      const replicaMutation = mutations[index]!;
      if (known[index]!.receipt || replicaMutation.entity.value === null) continue;
      if (replicaMutation.entity.kind === "folder-membership") {
        referencedKeys.add(key(["folder", replicaMutation.entity.folderId]));
        referencedKeys.add(key(["saved-post", replicaMutation.entity.statusId]));
      } else if (replicaMutation.entity.kind === "bookmark-evidence") {
        referencedKeys.add(key(["saved-post", replicaMutation.entity.statusId]));
      }
    }
    const referencedEntities = await Promise.all(
      [...referencedKeys]
        .filter((entityKey) => !entityByKey.has(entityKey))
        .map((entityKey) =>
          ctx.db
            .query("folderReplicaEntities")
            .withIndex("by_key", (q) => q.eq("key", entityKey))
            .unique(),
        ),
    );
    for (const entity of referencedEntities) {
      if (entity) entityByKey.set(entity.key, entity);
    }

    for (let index = 0; index < mutations.length; index += 1) {
      const replicaMutation = mutations[index]!;
      if (known[index]!.receipt || replicaMutation.entity.value === null) continue;
      const assertLiveReference = (entityKey: string, label: string): void => {
        const proposed = mutationByKey.get(entityKey);
        const existing = entityByKey.get(entityKey);
        if (
          (!proposed && (!existing || isTombstoned(existing.entity))) ||
          (proposed &&
            (isTombstoned(proposed.entity) ||
              (existing !== undefined && isTombstoned(existing.entity))))
        ) {
          throw new Error(
            `Replica data rejected: ${label} references a missing or tombstoned record`,
          );
        }
      };
      if (replicaMutation.entity.kind === "folder-membership") {
        assertLiveReference(
          key(["folder", replicaMutation.entity.folderId]),
          "folder-membership Folder",
        );
        assertLiveReference(
          key(["saved-post", replicaMutation.entity.statusId]),
          "folder-membership Saved Post",
        );
      } else if (replicaMutation.entity.kind === "bookmark-evidence") {
        assertLiveReference(
          key(["saved-post", replicaMutation.entity.statusId]),
          "bookmark-evidence Saved Post",
        );
      }
    }

    for (let index = 0; index < mutations.length; index += 1) {
      const replicaMutation = mutations[index]!;
      const prior = known[index]!;
      if (prior.receipt || !prior.entity) continue;
      if (replicaMutation.baseRevision > prior.entity.revision) {
        throw new Error("Replica data rejected: baseRevision is ahead of the entity revision");
      }
    }
    const atomicGroupSizes = new Map<string, number>();
    const atomicGroupReceiptCounts = new Map<string, number>();
    const atomicGroupConflicts = new Set<string>();
    for (let index = 0; index < mutations.length; index += 1) {
      const replicaMutation = mutations[index]!;
      const prior = known[index]!;
      if (replicaMutation.atomicGroupId === undefined) continue;
      const groupId = replicaMutation.atomicGroupId;
      const groupSize = replicaMutation.atomicGroupSize as number;
      atomicGroupSizes.set(groupId, groupSize);
      if (prior.receipt) {
        atomicGroupReceiptCounts.set(groupId, (atomicGroupReceiptCounts.get(groupId) ?? 0) + 1);
        continue;
      }
      if (
        replicaMutation.baseRevision !== (prior.entity?.revision ?? 0) ||
        (prior.entity !== null && isTombstoned(prior.entity.entity))
      ) {
        atomicGroupConflicts.add(groupId);
      }
    }
    for (const [groupId, groupSize] of atomicGroupSizes) {
      const receiptCount = atomicGroupReceiptCounts.get(groupId) ?? 0;
      if (receiptCount !== 0 && receiptCount !== groupSize) atomicGroupConflicts.add(groupId);
    }

    const cursor = await ctx.db
      .query("folderReplicaCursors")
      .withIndex("by_scope", (q) => q.eq("scope", "folder-replica"))
      .unique();
    let nextRevision = cursor?.revision ?? 0;
    const results: Array<{
      status: "accepted" | "conflict";
      revision: number;
      unchanged?: true;
    }> = [];

    for (let index = 0; index < mutations.length; index += 1) {
      const replicaMutation = mutations[index]!;
      const prior = known[index]!;
      if (prior.receipt) {
        let unchanged = false;
        if (prior.receipt.status === "accepted") {
          const receiptRevision = prior.receipt.revision;
          const change = await ctx.db
            .query("folderReplicaChanges")
            .withIndex("by_revision", (q) => q.eq("revision", receiptRevision))
            .unique();
          unchanged = change!.operationId !== replicaMutation.operationId;
        }
        results.push({
          status: prior.receipt.status,
          revision: prior.receipt.revision,
          ...(unchanged ? { unchanged: true as const } : {}),
        });
        continue;
      }
      if (
        replicaMutation.atomicGroupId !== undefined &&
        atomicGroupConflicts.has(replicaMutation.atomicGroupId)
      ) {
        const revision = prior.entity?.revision ?? 0;
        await ctx.db.insert("folderReplicaReceipts", {
          operationId: replicaMutation.operationId,
          status: "conflict",
          revision,
          atomicGroupId: replicaMutation.atomicGroupId,
          atomicGroupSize: replicaMutation.atomicGroupSize,
        });
        results.push({
          status: "conflict",
          revision,
        });
        continue;
      }

      const existing = prior.entity;
      let status: "accepted" | "conflict" = "accepted";
      let acceptedEntity = replicaMutation.entity;
      let revision = existing?.revision ?? 0;

      if (
        existing &&
        existing.entity.kind === "bookmark-evidence" &&
        replicaMutation.entity.kind === "bookmark-evidence" &&
        existing.entity.value !== null &&
        replicaMutation.entity.value !== null
      ) {
        if (replicaMutation.entity.value.observedAt <= existing.entity.value.observedAt) {
          acceptedEntity = existing.entity;
        }
      } else if (existing) {
        if (
          existing.entity.kind === "folder-membership" &&
          replicaMutation.entity.kind === "folder-membership" &&
          existing.entity.value !== null &&
          replicaMutation.entity.value !== null
        ) {
          acceptedEntity = existing.entity;
        } else if (replicaMutation.baseRevision === existing.revision) {
          if (isTombstoned(existing.entity) && replicaMutation.entity.value !== null) {
            status = "conflict";
          }
        } else if (existing.entity.value === null && replicaMutation.entity.value === null) {
          acceptedEntity = existing.entity;
        } else if (
          existing.entity.kind === "saved-post" &&
          replicaMutation.entity.kind === "saved-post" &&
          existing.entity.value !== null &&
          replicaMutation.entity.value !== null
        ) {
          const merged = mergeRicherSavedPost(existing.entity.value, replicaMutation.entity.value);
          if (merged === null) {
            status = "conflict";
          } else {
            acceptedEntity = { ...existing.entity, value: merged };
          }
        } else {
          status = "conflict";
        }
      } else if (replicaMutation.baseRevision !== 0) {
        throw new Error("Replica data rejected: baseRevision is ahead of the entity revision");
      }

      const entityChanged =
        !existing || JSON.stringify(existing.entity) !== JSON.stringify(acceptedEntity);
      let unchanged = false;
      if (status === "accepted" && (entityChanged || replicaMutation.atomicGroupId !== undefined)) {
        nextRevision += 1;
        revision = nextRevision;
        if (existing) {
          await ctx.db.patch(existing._id, {
            entity: acceptedEntity,
            revision,
          });
        } else {
          await ctx.db.insert("folderReplicaEntities", {
            key: acceptedEntity.key,
            entity: acceptedEntity,
            revision,
          });
        }
        await ctx.db.insert("folderReplicaChanges", {
          revision,
          operationId: replicaMutation.operationId,
          baseRevision: replicaMutation.baseRevision,
          ...(replicaMutation.atomicGroupId !== undefined
            ? {
                atomicGroupId: replicaMutation.atomicGroupId,
                atomicGroupSize: replicaMutation.atomicGroupSize,
              }
            : {}),
          entity: acceptedEntity,
        });
      } else if (status === "accepted") {
        unchanged = true;
      }

      await ctx.db.insert("folderReplicaReceipts", {
        operationId: replicaMutation.operationId,
        status,
        revision,
        ...(replicaMutation.atomicGroupId !== undefined
          ? {
              atomicGroupId: replicaMutation.atomicGroupId,
              atomicGroupSize: replicaMutation.atomicGroupSize,
            }
          : {}),
      });
      results.push({
        status,
        revision,
        ...(unchanged ? { unchanged: true as const } : {}),
      });
    }

    if (nextRevision !== (cursor?.revision ?? 0)) {
      if (cursor) await ctx.db.patch(cursor._id, { revision: nextRevision });
      else
        await ctx.db.insert("folderReplicaCursors", {
          scope: "folder-replica",
          revision: nextRevision,
        });
    }

    return { results };
  },
});

export const pull = query({
  args: {
    deviceKey: v.string(),
    cursor: v.number(),
    limit: v.number(),
  },
  returns: v.object({
    changes: v.array(wirePullChangeValidator),
    cursor: v.number(),
    done: v.boolean(),
  }),
  handler: async (ctx, args) => {
    assertDeviceKey(args.deviceKey);
    assertRevision("cursor", args.cursor);
    if (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > MAX_REPLICA_PAGE_SIZE) {
      throw new Error(
        `Replica data rejected: limit must be between 1 and ${MAX_REPLICA_PAGE_SIZE}`,
      );
    }
    const current = await ctx.db
      .query("folderReplicaCursors")
      .withIndex("by_scope", (q) => q.eq("scope", "folder-replica"))
      .unique();
    if (args.cursor > (current?.revision ?? 0)) {
      throw new Error("Replica data rejected: cursor is ahead of the change stream");
    }

    const rows = await ctx.db
      .query("folderReplicaChanges")
      .withIndex("by_revision", (q) => q.gt("revision", args.cursor))
      .take(args.limit + 1);
    const page = rows.slice(0, args.limit);
    let done = rows.length <= args.limit;
    const boundaryGroupId = page.at(-1)?.atomicGroupId;
    const lookahead = rows[args.limit];
    if (boundaryGroupId !== undefined && lookahead?.atomicGroupId === boundaryGroupId) {
      const groupSize = page[page.length - 1]!.atomicGroupSize;
      if (
        groupSize === undefined ||
        !Number.isSafeInteger(groupSize) ||
        groupSize < 2 ||
        groupSize > MAX_ATOMIC_GROUP_SIZE
      ) {
        throw new Error("Replica change stream contains an invalid atomic group");
      }
      let delivered = 0;
      for (let index = page.length - 1; index >= 0; index -= 1) {
        if (page[index]!.atomicGroupId !== boundaryGroupId) break;
        delivered += 1;
      }
      if (lookahead.atomicGroupSize !== groupSize) {
        throw new Error("Replica change stream atomic group size is inconsistent");
      }
      page.push(lookahead);
      delivered += 1;
      if (delivered > groupSize) {
        throw new Error("Replica change stream atomic group exceeds its declared size");
      }
      while (delivered < groupSize) {
        const after = page[page.length - 1]!.revision;
        const next = await ctx.db
          .query("folderReplicaChanges")
          .withIndex("by_revision", (q) => q.gt("revision", after))
          .first();
        if (!next || next.atomicGroupId !== boundaryGroupId || next.atomicGroupSize !== groupSize) {
          throw new Error("Replica change stream atomic group is incomplete or noncontiguous");
        }
        page.push(next);
        delivered += 1;
      }
      done = page[page.length - 1]!.revision === current!.revision;
    }

    const lastScannedRevision = page.at(-1)?.revision ?? args.cursor;
    const keysToCheck = new Set<string>();
    for (const row of page) {
      if (row.atomicGroupId === undefined) keysToCheck.add(row.entity.key);
    }
    const latestRevisions = new Map<string, number>();
    if (keysToCheck.size > 0) {
      const latestEntities = await Promise.all(
        [...keysToCheck].map((entityKey) =>
          ctx.db
            .query("folderReplicaEntities")
            .withIndex("by_key", (q) => q.eq("key", entityKey))
            .unique(),
        ),
      );
      for (const latest of latestEntities) {
        if (latest) latestRevisions.set(latest.key, latest.revision);
      }
    }
    const compacted = page.filter((row) => {
      if (row.atomicGroupId !== undefined) return true;
      const latestRevision = latestRevisions.get(row.entity.key);
      return latestRevision === undefined || row.revision >= latestRevision;
    });

    return {
      changes: compacted.map((row) => ({
        operationId: row.operationId,
        ...(row.baseRevision !== 0 ? { baseRevision: row.baseRevision } : {}),
        ...(row.atomicGroupId !== undefined
          ? {
              atomicGroupId: row.atomicGroupId,
              atomicGroupSize: row.atomicGroupSize,
            }
          : {}),
        entity: encodeWirePullEntity(row.entity),
        revision: row.revision,
      })),
      cursor: lastScannedRevision,
      done,
    };
  },
});
