import type {
  CollectionReplicaRemote,
  ReplicaChange,
  ReplicaEntity,
  ReplicaMutation,
  ReplicaPullResponse,
  ReplicaPushResponse,
  ReplicaPushResult,
} from "./replica";
import type { BookmarkEvidence, Folder, FolderMembership, SavedPost } from "./types";

/** The two Convex calls needed by the Folder replica seam. */
export interface ConvexReplicaCalls {
  mutation: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
  query: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
}

/** Opaque generated function references; only replica-client sees Convex codegen. */
export interface ConvexReplicaApiRefs {
  push: unknown;
  pull: unknown;
}

export interface ConvexWirePushResult {
  status: "accepted" | "conflict";
  revision: number;
  unchanged?: true;
}

export interface ConvexWirePushResponse {
  results: ConvexWirePushResult[];
}

export type ConvexWirePullEntity =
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
      value: {
        permalink?: string;
        author?: { screenName: string; userId?: string };
        text?: string;
        media?: Array<{ kind: "photo" | "video"; url?: string }>;
        postedAt?: string;
        capturedAt: number;
        note?: string;
        tags?: string[];
      } | null;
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

export interface ConvexWirePullChange {
  operationId: string;
  baseRevision?: number;
  entity: ConvexWirePullEntity;
  atomicGroupId?: string;
  atomicGroupSize?: number;
  revision: number;
}

export interface ConvexWirePullResponse {
  changes: ConvexWirePullChange[];
  cursor: number;
  done: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isIdentifier(value: unknown): value is string {
  return isString(value) && value.length > 0;
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function author(value: unknown): SavedPost["author"] | undefined {
  if (
    !record(value) ||
    !hasExactKeys(value, ["screenName"], ["userId"]) ||
    !isIdentifier(value.screenName) ||
    (Object.hasOwn(value, "userId") && !isIdentifier(value.userId))
  ) {
    return undefined;
  }
  return typeof value.userId === "string"
    ? { screenName: value.screenName, userId: value.userId }
    : { screenName: value.screenName };
}

function media(value: unknown): SavedPost["media"] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: SavedPost["media"] = [];
  for (const item of value) {
    if (
      !record(item) ||
      !hasExactKeys(item, ["kind"], ["url"]) ||
      (item.kind !== "photo" && item.kind !== "video") ||
      (Object.hasOwn(item, "url") && !isString(item.url))
    ) {
      return undefined;
    }
    parsed.push(
      typeof item.url === "string" ? { kind: item.kind, url: item.url } : { kind: item.kind },
    );
  }
  return parsed;
}

function folder(value: unknown, folderId: string): Folder | null | undefined {
  if (value === null) return null;
  if (
    !record(value) ||
    !hasExactKeys(value, ["name", "sortIndex", "createdAt"], ["updatedAt", "deletedAt"]) ||
    !isString(value.name) ||
    !isRevision(value.sortIndex) ||
    !isRevision(value.createdAt) ||
    (Object.hasOwn(value, "updatedAt") && !isRevision(value.updatedAt)) ||
    (Object.hasOwn(value, "deletedAt") && !isRevision(value.deletedAt))
  ) {
    return undefined;
  }
  return {
    folderId,
    name: value.name,
    sortIndex: value.sortIndex,
    createdAt: value.createdAt,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : value.createdAt,
    deletedAt: typeof value.deletedAt === "number" ? value.deletedAt : null,
  };
}

function savedPost(value: unknown, statusId: string): SavedPost | null | undefined {
  if (value === null) return null;
  if (
    !record(value) ||
    !hasExactKeys(
      value,
      ["capturedAt"],
      ["permalink", "author", "text", "media", "postedAt", "note", "tags"],
    ) ||
    !isRevision(value.capturedAt)
  ) {
    return undefined;
  }
  let parsedPermalink: string | null = null;
  if (Object.hasOwn(value, "permalink")) {
    if (!isString(value.permalink)) return undefined;
    parsedPermalink = value.permalink;
  }
  let parsedMedia: SavedPost["media"] = [];
  if (Object.hasOwn(value, "media")) {
    const validatedMedia = media(value.media);
    if (validatedMedia === undefined) return undefined;
    parsedMedia = validatedMedia;
  }
  let parsedNote = "";
  if (Object.hasOwn(value, "note")) {
    if (!isString(value.note)) return undefined;
    parsedNote = value.note;
  }
  let parsedTags: string[] = [];
  if (Object.hasOwn(value, "tags")) {
    if (!Array.isArray(value.tags) || !value.tags.every(isString)) return undefined;
    parsedTags = [...value.tags];
  }
  const parsed: SavedPost = {
    statusId,
    permalink: parsedPermalink,
    media: parsedMedia,
    capturedAt: value.capturedAt,
    note: parsedNote,
    tags: parsedTags,
  };
  if (Object.hasOwn(value, "author")) {
    const parsedAuthor = author(value.author);
    if (parsedAuthor === undefined) return undefined;
    parsed.author = parsedAuthor;
  }
  if (Object.hasOwn(value, "text")) {
    if (!isString(value.text)) return undefined;
    parsed.text = value.text;
  }
  if (Object.hasOwn(value, "postedAt")) {
    if (!isString(value.postedAt)) return undefined;
    parsed.postedAt = value.postedAt;
  }
  return parsed;
}

function membership(
  value: unknown,
  folderId: string,
  statusId: string,
): FolderMembership | null | undefined {
  if (value === null) return null;
  if (!record(value) || !hasExactKeys(value, ["addedAt"]) || !isRevision(value.addedAt)) {
    return undefined;
  }
  return {
    folderId,
    statusId,
    addedAt: value.addedAt,
  };
}

function evidence(
  value: unknown,
  statusId: string,
  xAccountId: string,
): BookmarkEvidence | null | undefined {
  if (value === null) return null;
  if (
    !record(value) ||
    !hasExactKeys(value, ["outcome", "observedAt"]) ||
    (value.outcome !== "confirmed" && value.outcome !== "failed" && value.outcome !== "skipped") ||
    !isRevision(value.observedAt)
  ) {
    return undefined;
  }
  return {
    statusId,
    xAccountId,
    outcome: value.outcome,
    observedAt: value.observedAt,
  };
}

function replicaEntity(value: unknown): ReplicaEntity | undefined {
  if (!record(value) || !isString(value.kind)) return undefined;
  switch (value.kind) {
    case "folder": {
      if (!hasExactKeys(value, ["kind", "folderId", "value"]) || !isIdentifier(value.folderId)) {
        return undefined;
      }
      const parsed = folder(value.value, value.folderId);
      if (parsed === undefined) return undefined;
      return {
        kind: "folder",
        key: JSON.stringify(["folder", value.folderId]),
        folderId: value.folderId,
        value: parsed,
      };
    }
    case "saved-post": {
      if (!hasExactKeys(value, ["kind", "statusId", "value"]) || !isIdentifier(value.statusId)) {
        return undefined;
      }
      const parsed = savedPost(value.value, value.statusId);
      if (parsed === undefined) return undefined;
      return {
        kind: "saved-post",
        key: JSON.stringify(["saved-post", value.statusId]),
        statusId: value.statusId,
        value: parsed,
      };
    }
    case "folder-membership": {
      if (
        !hasExactKeys(value, ["kind", "folderId", "statusId", "value"]) ||
        !isIdentifier(value.folderId) ||
        !isIdentifier(value.statusId)
      ) {
        return undefined;
      }
      const parsed = membership(value.value, value.folderId, value.statusId);
      if (parsed === undefined) return undefined;
      return {
        kind: "folder-membership",
        key: JSON.stringify(["folder-membership", value.folderId, value.statusId]),
        folderId: value.folderId,
        statusId: value.statusId,
        value: parsed,
      };
    }
    case "bookmark-evidence": {
      if (
        !hasExactKeys(value, ["kind", "statusId", "xAccountId", "value"]) ||
        !isIdentifier(value.statusId) ||
        !isIdentifier(value.xAccountId)
      ) {
        return undefined;
      }
      const parsed = evidence(value.value, value.statusId, value.xAccountId);
      if (parsed === undefined) return undefined;
      return {
        kind: "bookmark-evidence",
        key: JSON.stringify(["bookmark-evidence", value.statusId, value.xAccountId]),
        statusId: value.statusId,
        xAccountId: value.xAccountId,
        value: parsed,
      };
    }
    default:
      return undefined;
  }
}

function atomicGroup(
  value: Record<string, unknown>,
): Pick<ReplicaMutation, "atomicGroupId" | "atomicGroupSize"> | undefined {
  const hasId = Object.hasOwn(value, "atomicGroupId");
  const hasSize = Object.hasOwn(value, "atomicGroupSize");
  if (!hasId && !hasSize) return {};
  if (
    !hasId ||
    !hasSize ||
    !isIdentifier(value.atomicGroupId) ||
    !isRevision(value.atomicGroupSize) ||
    value.atomicGroupSize < 2 ||
    value.atomicGroupSize > 256
  ) {
    return undefined;
  }
  return {
    atomicGroupId: value.atomicGroupId,
    atomicGroupSize: value.atomicGroupSize,
  };
}

function replicaChange(value: unknown): ReplicaChange | undefined {
  if (
    !record(value) ||
    !hasExactKeys(
      value,
      ["operationId", "entity", "revision"],
      ["baseRevision", "atomicGroupId", "atomicGroupSize"],
    ) ||
    !isIdentifier(value.operationId) ||
    (Object.hasOwn(value, "baseRevision") && !isRevision(value.baseRevision)) ||
    !isRevision(value.revision) ||
    value.revision === 0
  ) {
    return undefined;
  }
  const entity = replicaEntity(value.entity);
  const group = atomicGroup(value);
  if (entity === undefined || group === undefined) return undefined;
  return {
    operationId: value.operationId,
    baseRevision: typeof value.baseRevision === "number" ? value.baseRevision : 0,
    entity,
    revision: value.revision,
    ...group,
  };
}

function pushResult(value: unknown, mutations: readonly ReplicaMutation[]): ReplicaPushResponse {
  if (
    !record(value) ||
    !hasExactKeys(value, ["results"]) ||
    !Array.isArray(value.results) ||
    value.results.length !== mutations.length
  ) {
    throw new Error("Invalid Convex Folder replica push response.");
  }
  const rawResults: readonly unknown[] = value.results;
  const results: ReplicaPushResult[] = [];
  for (const [index, mutation] of mutations.entries()) {
    const result: unknown = rawResults[index];
    if (
      !record(result) ||
      !hasExactKeys(result, ["status", "revision"], ["unchanged"]) ||
      (result.status !== "accepted" && result.status !== "conflict") ||
      !isRevision(result.revision) ||
      (Object.hasOwn(result, "unchanged") && result.unchanged !== true)
    ) {
      throw new Error("Invalid Convex Folder replica push response.");
    }
    results.push({
      operationId: mutation.operationId,
      status: result.status,
      revision: result.revision,
      ...(result.unchanged === true ? { unchanged: true } : {}),
    });
  }
  return { results };
}

function encodeEntity(entity: ReplicaEntity): Record<string, unknown> {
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

function encodeMutation(mutation: ReplicaMutation): Record<string, unknown> {
  return {
    operationId: mutation.operationId,
    ...(mutation.baseRevision !== 0 ? { baseRevision: mutation.baseRevision } : {}),
    ...(mutation.atomicGroupId !== undefined
      ? {
          atomicGroupId: mutation.atomicGroupId,
          atomicGroupSize: mutation.atomicGroupSize,
        }
      : {}),
    entity: encodeEntity(mutation.entity),
  };
}

function pullResult(value: unknown): ReplicaPullResponse {
  if (
    !record(value) ||
    !hasExactKeys(value, ["changes", "cursor", "done"]) ||
    !Array.isArray(value.changes) ||
    !isRevision(value.cursor) ||
    typeof value.done !== "boolean"
  ) {
    throw new Error("Invalid Convex Folder replica pull response.");
  }
  const changes: ReplicaChange[] = [];
  for (const change of value.changes) {
    const parsed = replicaChange(change);
    if (parsed === undefined) {
      throw new Error("Invalid Convex Folder replica pull response.");
    }
    changes.push(parsed);
  }
  return { changes, cursor: value.cursor, done: value.done };
}

/**
 * Bounds one Convex call. A hung endpoint must fail the SYNC, not the worker:
 * Chrome kills an MV3 service worker that waits on a blackholed fetch, and
 * every message awaiting that worker then resolves empty — which surfaces
 * report as "Invalid collections response". The rejection is a TypeError so
 * the replica store records "offline", the state that promises a retry,
 * rather than "failed", which asks the user to act.
 */
export function boundedReplicaCalls(
  calls: ConvexReplicaCalls,
  timeoutMs: number,
): ConvexReplicaCalls {
  const bound = <T>(call: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new TypeError("Convex Folder replica did not answer in time.")),
        timeoutMs,
      );
    });
    // The loser of the race keeps running — a late answer is simply ignored —
    // but its timer is cleared so the worker can idle out on schedule.
    return Promise.race([call, expired]).finally(() => clearTimeout(timer));
  };
  return {
    mutation: (ref, args) => bound(calls.mutation(ref, args)),
    query: (ref, args) => bound(calls.query(ref, args)),
  };
}

/**
 * A small HTTP adapter. It stamps the device key on each call but never sends
 * it through the local Folder store, replica metadata, or UI response shapes.
 */
export class ConvexFolderReplica implements CollectionReplicaRemote {
  constructor(
    private readonly calls: ConvexReplicaCalls,
    private readonly api: ConvexReplicaApiRefs,
    private readonly deviceKey: string,
  ) {}

  async push(mutations: readonly ReplicaMutation[]): Promise<ReplicaPushResponse> {
    return pushResult(
      await this.calls.mutation(this.api.push, {
        deviceKey: this.deviceKey,
        mutations: mutations.map(encodeMutation),
      }),
      mutations,
    );
  }

  async pull({ cursor, limit }: { cursor: number; limit: number }): Promise<ReplicaPullResponse> {
    return pullResult(
      await this.calls.query(this.api.pull, {
        deviceKey: this.deviceKey,
        cursor,
        limit,
      }),
    );
  }
}
