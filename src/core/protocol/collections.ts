import { isCacheObservation, type CacheObservation } from "@/core/cache-observation";
import { isXId } from "@/core/protocol/x-id";
import { FOLDER_ID_RE } from "@/packages/folders/ids";
import type { CollectionReplicaStatus } from "@/packages/folders/replica";
import type {
  BookmarkEvidence,
  BookmarkOutcome,
  Folder,
  FolderDisposition,
  FolderPage,
  PostCapture,
  SaveOutcome,
  SavedPost,
} from "@/packages/folders/types";

/**
 * The `lasso:collections` worker family — the only way any surface reaches
 * Folders. Its operations mirror the `CollectionStore` contract one-for-one,
 * plus two count reads the picker, Options and the popup all render.
 *
 * Two properties are enforced by the SHAPE of these messages, not by a rule a
 * caller has to remember:
 *
 * **Account-free.** No request or response carries an Owner, an `ownerUserId` or
 * a screen name. The single field in the family that may hold an X account id is
 * `xAccountId` on the bookmark-evidence write, where it is an attribute of an
 * observation. Every message is validated by EXACT key set, so an account field
 * added under any name makes an otherwise-valid message invalid — a rename does
 * not evade it.
 *
 * **Saved-once.** No operation can produce a second Saved Post for one status
 * id: filing into a second Folder adds a membership row, and re-filing where the
 * post already sits answers `already-there` without writing.
 *
 * Writes carry an observation token minted by `begin`, so a write the user
 * started before Privacy Clear cannot land after it (the same fence the List and
 * GraphQL caches use). Reads need no token — a stale read returns stale data,
 * which is harmless; a stale write would resurrect deleted data.
 */

// --- declared bounds ---------------------------------------------------------
// Every string and array on the wire has one. Exported so the surfaces that
// build these messages can stop the user at the limit rather than submitting a
// write that will be rejected.

/** Matches the X List-name bound `list-cache.ts` already applies. */
export const MAX_FOLDER_NAME = 100;
/** Live (non-deleted) Folders. Options disables its create control here. */
export const MAX_LIVE_FOLDERS = 200;
export const MAX_FOLDER_ID = 64;
export const MAX_NOTE = 2000;
export const MAX_TAGS = 32;
export const MAX_TAG = 48;
/** An X Premium post; the capture keeps what was rendered. */
export const MAX_POST_TEXT = 25_000;
export const MAX_MEDIA = 8;
export const MAX_URL = 2048;
export const MAX_SCREEN_NAME = 20;
export const MAX_POSTED_AT = 64;
export const MAX_PAGE_LIMIT = 100;
export const MAX_CURSOR = 128;
export const MAX_X_ACCOUNT_ID = 64;
/** X status ids and namespaced identities captured from other supported sites. */
const POST_ID_RE = /^(?:[1-9][0-9]{0,63}|(?:threads|instagram):[A-Za-z0-9._~-]{1,128})$/;

const isPostId = (value: unknown): value is string =>
  typeof value === "string" && POST_ID_RE.test(value);
/** Evidence rows for one post — one per X account the bookmark leg has run for. */
export const MAX_EVIDENCE_ROWS = 64;
/**
 * Folders a `list-folders` response may carry. Larger than MAX_LIVE_FOLDERS
 * because `includeDeleted` also returns tombstones, which reserve ids and are
 * not pruned yet (a Folders-workshop concern, not this layer's).
 */
export const MAX_STORED_FOLDERS = MAX_LIVE_FOLDERS * 4;

const TYPE = "lasso:collections";

export type CollectionsOperation =
  | "begin"
  | "list-folders"
  | "folders-holding"
  | "create-folder"
  | "rename-folder"
  | "reorder-folders"
  | "delete-folder"
  | "save-post"
  | "remove-from-folder"
  | "delete-saved-post"
  | "get-saved-post"
  | "set-note"
  | "set-tags"
  | "record-bookmark-evidence"
  | "list-bookmark-evidence"
  | "count-folder"
  | "count-folder-shared"
  | "count-folders"
  | "counts"
  | "read-folder-page"
  | "save-to-default-folder"
  | "sync-now"
  | "replica-status";

export type CollectionsRequest =
  | { type: typeof TYPE; operation: "begin" }
  | { type: typeof TYPE; operation: "list-folders"; includeDeleted: boolean }
  | { type: typeof TYPE; operation: "folders-holding"; statusId: string }
  | { type: typeof TYPE; operation: "create-folder"; name: string; token: CacheObservation }
  | {
      type: typeof TYPE;
      operation: "rename-folder";
      folderId: string;
      name: string;
      token: CacheObservation;
    }
  | {
      type: typeof TYPE;
      operation: "reorder-folders";
      folderIds: string[];
      token: CacheObservation;
    }
  | {
      type: typeof TYPE;
      operation: "delete-folder";
      folderId: string;
      disposition: FolderDisposition;
      token: CacheObservation;
    }
  | {
      type: typeof TYPE;
      operation: "save-post";
      folderId: string;
      capture: PostCapture;
      token: CacheObservation;
    }
  | {
      type: typeof TYPE;
      operation: "remove-from-folder";
      folderId: string;
      statusId: string;
      token: CacheObservation;
    }
  | {
      type: typeof TYPE;
      operation: "delete-saved-post";
      statusId: string;
      token: CacheObservation;
    }
  | { type: typeof TYPE; operation: "get-saved-post"; statusId: string }
  | {
      type: typeof TYPE;
      operation: "set-note";
      statusId: string;
      note: string;
      token: CacheObservation;
    }
  | {
      type: typeof TYPE;
      operation: "set-tags";
      statusId: string;
      tags: string[];
      token: CacheObservation;
    }
  | {
      type: typeof TYPE;
      operation: "record-bookmark-evidence";
      statusId: string;
      /** The ONE account-bearing field in this family. */
      xAccountId: string;
      outcome: BookmarkOutcome;
      observedAt: number;
      token: CacheObservation;
    }
  | { type: typeof TYPE; operation: "list-bookmark-evidence"; statusId: string }
  | { type: typeof TYPE; operation: "count-folder"; folderId: string }
  /** Adds the O(posts-in-folder) shared count; only the delete confirmation asks. */
  | { type: typeof TYPE; operation: "count-folder-shared"; folderId: string }
  | { type: typeof TYPE; operation: "count-folders" }
  | { type: typeof TYPE; operation: "counts" }
  | {
      type: typeof TYPE;
      operation: "read-folder-page";
      folderId: string;
      limit: number;
      cursor: string | null;
    }
  /**
   * Resolve the default Folder and file into it, as ONE operation. Compound on
   * purpose: seeding, adopting and filing cannot be composed by the caller, or
   * two fast presses on a fresh install would race and mint two Folders.
   */
  | {
      type: typeof TYPE;
      operation: "save-to-default-folder";
      capture: PostCapture;
      token: CacheObservation;
    }
  | { type: typeof TYPE; operation: "sync-now" }
  | { type: typeof TYPE; operation: "replica-status" };

/** Folder count is bounded by MAX_LIVE_FOLDERS; posts is the deduped total. */
export interface CollectionCounts {
  folders: number;
  savedPosts: number;
}

/**
 * A Folder's membership count, and how many of those posts another live
 * Folder ALSO holds — the two numbers a delete confirmation needs to tell
 * "tidy-up" from "lose a save" before the user commits to a disposition.
 */
export interface FolderCounts {
  count: number;
  shared: number;
}

/**
 * What the no-picker save did, in the detail Undo needs. `saved` is per
 * (folder id, status id); `createdSavedPost` says whether this gesture minted
 * the Saved Post, so Undo removes it only when it did.
 */
export type DefaultSaveOutcome =
  | {
      status: "saved";
      saved: "created" | "already-there";
      createdSavedPost: boolean;
      folderId: string;
      folderName: string;
      statusId: string;
    }
  /** The user chose "None — always ask". Nothing was written. */
  | { status: "ask" }
  /** The capture carried no durable identity. Nothing was written. */
  | { status: "unsavable" };

export type CollectionsSuccess =
  | { token: CacheObservation }
  | { folders: Folder[] }
  | { folderIds: string[] }
  | { folder: Folder }
  /**
   * `createdSavedPost` says whether THIS save minted the Saved Post row, so
   * Undo (armed by the caller) knows whether removing it is safe — the same
   * worker-side pre-read `save-to-default-folder` already does, so two fast
   * presses cannot race the read against the write.
   */
  | { outcome: SaveOutcome; createdSavedPost: boolean }
  | { post: SavedPost | null }
  | { evidence: BookmarkEvidence[] }
  | { count: number }
  | FolderCounts
  | { folderCounts: Record<string, number> }
  | { counts: CollectionCounts }
  | { page: FolderPage }
  | { defaultSave: DefaultSaveOutcome }
  | { replicaStatus: CollectionReplicaStatus }
  | Record<string, never>;

export type CollectionsResponse =
  | ({ ok: true } & CollectionsSuccess)
  | { ok: false; error: string };

// --- shared primitives -------------------------------------------------------

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Code points, not UTF-16 units — an emoji must not cost a user two characters. */
const atMost = (value: string, max: number): boolean => {
  let count = 0;
  for (const _point of value) {
    count += 1;
    if (count > max) return false;
  }
  return true;
};

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && atMost(value, max);

const nonEmpty = (value: unknown, max: number): value is string =>
  boundedString(value, max) && value.trim().length > 0;

const folderId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_FOLDER_ID && FOLDER_ID_RE.test(value);

const boundedArray = (value: unknown, max: number): value is unknown[] =>
  Array.isArray(value) && value.length <= max;

const keysAre = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

const nonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isOutcome = (value: unknown): value is BookmarkOutcome =>
  value === "confirmed" || value === "failed" || value === "skipped";

const isDisposition = (value: unknown): value is FolderDisposition =>
  value === "keep-posts" || value === "delete-orphaned-posts";

const isMedia = (value: unknown): boolean =>
  record(value) &&
  (value.kind === "photo" || value.kind === "video") &&
  (keysAre(value, ["kind"]) ||
    (keysAre(value, ["kind", "url"]) && boundedString(value.url, MAX_URL)));

const isAuthor = (value: unknown): boolean =>
  record(value) &&
  nonEmpty(value.screenName, MAX_SCREEN_NAME) &&
  (keysAre(value, ["screenName"]) ||
    (keysAre(value, ["screenName", "userId"]) && isXId(value.userId)));

/**
 * The capture as it crosses the boundary. `statusId` may be null — the reader
 * says so when X exposed no durable identity — and the worker answers
 * `unsavable` rather than inventing one.
 */
const isCapture = (value: unknown): value is PostCapture => {
  if (!record(value)) return false;
  const optional = ["author", "text", "postedAt"] as const;
  const allowed = new Set(["statusId", "permalink", "media", ...optional]);
  if (!Object.keys(value).every((key) => allowed.has(key))) return false;
  if (!Object.hasOwn(value, "statusId") || !Object.hasOwn(value, "permalink")) return false;
  if (!Object.hasOwn(value, "media")) return false;
  if (value.statusId !== null && !isPostId(value.statusId)) return false;
  if (value.permalink !== null && !boundedString(value.permalink, MAX_URL)) return false;
  if (!boundedArray(value.media, MAX_MEDIA) || !value.media.every(isMedia)) return false;
  if (Object.hasOwn(value, "author") && !isAuthor(value.author)) return false;
  if (Object.hasOwn(value, "text") && !boundedString(value.text, MAX_POST_TEXT)) return false;
  if (Object.hasOwn(value, "postedAt") && !boundedString(value.postedAt, MAX_POSTED_AT))
    return false;
  return true;
};

/** Exact key set per operation. `token` is present exactly on the writes. */
const REQUEST_KEYS: Record<CollectionsOperation, readonly string[]> = {
  begin: ["type", "operation"],
  "list-folders": ["type", "operation", "includeDeleted"],
  "folders-holding": ["type", "operation", "statusId"],
  "create-folder": ["type", "operation", "name", "token"],
  "rename-folder": ["type", "operation", "folderId", "name", "token"],
  "reorder-folders": ["type", "operation", "folderIds", "token"],
  "delete-folder": ["type", "operation", "folderId", "disposition", "token"],
  "save-post": ["type", "operation", "folderId", "capture", "token"],
  "remove-from-folder": ["type", "operation", "folderId", "statusId", "token"],
  "delete-saved-post": ["type", "operation", "statusId", "token"],
  "get-saved-post": ["type", "operation", "statusId"],
  "set-note": ["type", "operation", "statusId", "note", "token"],
  "set-tags": ["type", "operation", "statusId", "tags", "token"],
  "record-bookmark-evidence": [
    "type",
    "operation",
    "statusId",
    "xAccountId",
    "outcome",
    "observedAt",
    "token",
  ],
  "list-bookmark-evidence": ["type", "operation", "statusId"],
  "count-folder": ["type", "operation", "folderId"],
  "count-folder-shared": ["type", "operation", "folderId"],
  "count-folders": ["type", "operation"],
  counts: ["type", "operation"],
  "read-folder-page": ["type", "operation", "folderId", "limit", "cursor"],
  "save-to-default-folder": ["type", "operation", "capture", "token"],
  "sync-now": ["type", "operation"],
  "replica-status": ["type", "operation"],
};

/**
 * Derived from REQUEST_KEYS, which `isOperation` already treats as the one
 * authority — a second hand-kept list is a second thing to forget. A capability
 * table can walk this and be exhaustive by construction.
 */
const isOperation = (value: unknown): value is CollectionsOperation =>
  typeof value === "string" && Object.hasOwn(REQUEST_KEYS, value);

export const COLLECTIONS_OPERATIONS = Object.keys(REQUEST_KEYS).filter(isOperation);

/**
 * The operations that change data, and so must carry a Clear fence. Also
 * derived: carrying a `token` IS what makes an operation a write, so the two
 * cannot disagree.
 */
export const COLLECTIONS_WRITES = COLLECTIONS_OPERATIONS.filter((operation) =>
  REQUEST_KEYS[operation].includes("token"),
);

/** Fails closed: an unknown operation, an extra key or a wrong type is rejected. */
export function isCollectionsRequest(msg: unknown): msg is CollectionsRequest {
  if (!record(msg) || msg.type !== TYPE || !isOperation(msg.operation)) return false;
  const operation = msg.operation;
  if (!keysAre(msg, REQUEST_KEYS[operation])) return false;
  // Every write is fenced; no read is.
  if (COLLECTIONS_WRITES.includes(operation) && !isCacheObservation(msg.token)) return false;

  switch (operation) {
    case "begin":
    case "count-folders":
    case "counts":
    case "sync-now":
    case "replica-status":
      return true;
    case "list-folders":
      return typeof msg.includeDeleted === "boolean";
    case "folders-holding":
    case "get-saved-post":
    case "delete-saved-post":
      return isPostId(msg.statusId);
    case "list-bookmark-evidence":
      return isXId(msg.statusId);
    case "create-folder":
      return nonEmpty(msg.name, MAX_FOLDER_NAME);
    case "rename-folder":
      return folderId(msg.folderId) && nonEmpty(msg.name, MAX_FOLDER_NAME);
    case "reorder-folders":
      return boundedArray(msg.folderIds, MAX_LIVE_FOLDERS) && msg.folderIds.every(folderId);
    case "delete-folder":
      return folderId(msg.folderId) && isDisposition(msg.disposition);
    case "save-post":
      return folderId(msg.folderId) && isCapture(msg.capture);
    case "remove-from-folder":
      return folderId(msg.folderId) && isPostId(msg.statusId);
    case "set-note":
      return isPostId(msg.statusId) && boundedString(msg.note, MAX_NOTE);
    case "set-tags":
      return (
        isPostId(msg.statusId) &&
        boundedArray(msg.tags, MAX_TAGS) &&
        msg.tags.every((tag) => nonEmpty(tag, MAX_TAG))
      );
    case "record-bookmark-evidence":
      return (
        isXId(msg.statusId) &&
        nonEmpty(msg.xAccountId, MAX_X_ACCOUNT_ID) &&
        isOutcome(msg.outcome) &&
        nonNegativeInt(msg.observedAt)
      );
    case "count-folder":
    case "count-folder-shared":
      return folderId(msg.folderId);
    case "save-to-default-folder":
      return isCapture(msg.capture);
    case "read-folder-page":
      return (
        folderId(msg.folderId) &&
        nonNegativeInt(msg.limit) &&
        msg.limit > 0 &&
        msg.limit <= MAX_PAGE_LIMIT &&
        (msg.cursor === null || boundedString(msg.cursor, MAX_CURSOR))
      );
  }
}

// --- response validation -----------------------------------------------------
// The caller re-validates before believing a response: a compromised or drifted
// worker must not be able to hand a surface a shape it will render.

const isFolder = (value: unknown): value is Folder =>
  record(value) &&
  keysAre(value, ["folderId", "name", "sortIndex", "createdAt", "updatedAt", "deletedAt"]) &&
  folderId(value.folderId) &&
  boundedString(value.name, MAX_FOLDER_NAME) &&
  nonNegativeInt(value.sortIndex) &&
  nonNegativeInt(value.createdAt) &&
  nonNegativeInt(value.updatedAt) &&
  (value.deletedAt === null || nonNegativeInt(value.deletedAt));

const isSavedPost = (value: unknown): value is SavedPost => {
  if (!record(value)) return false;
  const allowed = new Set([
    "statusId",
    "permalink",
    "author",
    "text",
    "media",
    "postedAt",
    "capturedAt",
    "note",
    "tags",
  ]);
  if (!Object.keys(value).every((key) => allowed.has(key))) return false;
  const { capturedAt, note, tags, ...capture } = value;
  return (
    isCapture({ ...capture, statusId: value.statusId }) &&
    isPostId(value.statusId) &&
    nonNegativeInt(capturedAt) &&
    boundedString(note, MAX_NOTE) &&
    boundedArray(tags, MAX_TAGS) &&
    tags.every((tag) => boundedString(tag, MAX_TAG))
  );
};

const isEvidence = (value: unknown): value is BookmarkEvidence =>
  record(value) &&
  keysAre(value, ["statusId", "xAccountId", "outcome", "observedAt"]) &&
  isXId(value.statusId) &&
  nonEmpty(value.xAccountId, MAX_X_ACCOUNT_ID) &&
  isOutcome(value.outcome) &&
  nonNegativeInt(value.observedAt);

const isSaveOutcome = (value: unknown): value is SaveOutcome =>
  record(value) &&
  ((keysAre(value, ["status"]) && value.status === "unsavable") ||
    (keysAre(value, ["status", "statusId"]) &&
      (value.status === "saved" || value.status === "already-there") &&
      isPostId(value.statusId)));

const isPage = (value: unknown, limit: number): value is FolderPage =>
  record(value) &&
  keysAre(value, ["posts", "nextCursor"]) &&
  boundedArray(value.posts, limit) &&
  value.posts.every(isSavedPost) &&
  (value.nextCursor === null || boundedString(value.nextCursor, MAX_CURSOR));

const isDefaultSaveOutcome = (value: unknown): value is DefaultSaveOutcome => {
  if (!record(value)) return false;
  if (value.status === "ask" || value.status === "unsavable") return keysAre(value, ["status"]);
  return (
    keysAre(value, ["status", "saved", "createdSavedPost", "folderId", "folderName", "statusId"]) &&
    value.status === "saved" &&
    (value.saved === "created" || value.saved === "already-there") &&
    typeof value.createdSavedPost === "boolean" &&
    folderId(value.folderId) &&
    nonEmpty(value.folderName, MAX_FOLDER_NAME) &&
    isPostId(value.statusId)
  );
};

const isCounts = (value: unknown): value is CollectionCounts =>
  record(value) &&
  keysAre(value, ["folders", "savedPosts"]) &&
  nonNegativeInt(value.folders) &&
  value.folders <= MAX_LIVE_FOLDERS &&
  nonNegativeInt(value.savedPosts);

const isFolderCountsMap = (value: unknown): value is Record<string, number> => {
  if (!record(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_LIVE_FOLDERS &&
    entries.every(([key, count]) => folderId(key) && nonNegativeInt(count))
  );
};

const isReplicaStatus = (value: unknown): value is CollectionReplicaStatus =>
  record(value) &&
  keysAre(value, ["state", "updatedAt", "error", "conflicts"]) &&
  (value.state === "local-only" ||
    value.state === "syncing" ||
    value.state === "current" ||
    value.state === "offline" ||
    value.state === "failed" ||
    value.state === "conflict") &&
  (value.updatedAt === null || nonNegativeInt(value.updatedAt)) &&
  (value.error === null || boundedString(value.error, MAX_NOTE)) &&
  nonNegativeInt(value.conflicts);

/** Exact key set per successful response, so a stray field is a failure. */
function validateSuccess(
  request: CollectionsRequest,
  response: Record<string, unknown>,
): response is Record<string, unknown> & CollectionsResponse {
  const payload = { ...response };
  delete payload.ok;
  const only = (key: string, check: (value: unknown) => boolean): boolean =>
    keysAre(payload, [key]) && check(payload[key]);

  switch (request.operation) {
    case "begin":
      return only("token", isCacheObservation);
    case "list-folders":
      return only(
        "folders",
        (value) => boundedArray(value, MAX_STORED_FOLDERS) && value.every(isFolder),
      );
    case "folders-holding":
      return only(
        "folderIds",
        (value) => boundedArray(value, MAX_LIVE_FOLDERS) && value.every(folderId),
      );
    case "create-folder":
      return only("folder", isFolder);
    case "save-post":
      return (
        keysAre(payload, ["outcome", "createdSavedPost"]) &&
        isSaveOutcome(payload.outcome) &&
        typeof payload.createdSavedPost === "boolean"
      );
    case "get-saved-post":
      return only("post", (value) => value === null || isSavedPost(value));
    case "list-bookmark-evidence":
      return only(
        "evidence",
        (value) => boundedArray(value, MAX_EVIDENCE_ROWS) && value.every(isEvidence),
      );
    case "count-folder":
      return only("count", nonNegativeInt);
    case "count-folder-shared":
      return (
        keysAre(payload, ["count", "shared"]) &&
        nonNegativeInt(payload.count) &&
        nonNegativeInt(payload.shared)
      );
    case "count-folders":
      return only("folderCounts", isFolderCountsMap);
    case "counts":
      return only("counts", isCounts);
    case "read-folder-page":
      return only("page", (value) => isPage(value, request.limit));
    case "save-to-default-folder":
      return only("defaultSave", isDefaultSaveOutcome);
    case "sync-now":
    case "replica-status":
      return only("replicaStatus", isReplicaStatus);
    case "rename-folder":
    case "reorder-folders":
    case "delete-folder":
    case "remove-from-folder":
    case "delete-saved-post":
    case "set-note":
    case "set-tags":
    case "record-bookmark-evidence":
      // Every write answers with an acknowledgement and nothing else.
      return Object.keys(payload).length === 0;
  }
}

/**
 * Submits a collections request and re-validates the answer. A malformed,
 * extra-keyed or wrongly-typed success throws rather than being returned, and an
 * `ok:false` surfaces its error — so no caller is ever told a save landed when
 * it did not.
 */
export async function requestCollections(
  request: CollectionsRequest,
): Promise<CollectionsResponse> {
  if (!isCollectionsRequest(request)) throw new Error("Invalid collections request");
  const response: unknown = await chrome.runtime.sendMessage(request);
  if (!record(response) || typeof response.ok !== "boolean")
    throw new Error("Invalid collections response");
  if (!response.ok) {
    if (typeof response.error !== "string" || response.error.length === 0)
      throw new Error("Invalid collections response");
    throw new Error(response.error);
  }
  if (!validateSuccess(request, response)) throw new Error("Invalid collections response");
  return response;
}
