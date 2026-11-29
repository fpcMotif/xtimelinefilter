import type { CacheObservation } from "@/core/cache-observation";
import {
  requestCollections,
  type CollectionCounts,
  type FolderCounts,
} from "@/core/protocol/collections";
import { hasWorkerTransport } from "@/core/worker-transport";
import type { CollectionReplicaStatus } from "@/packages/folders/replica";
import type { Folder, FolderDisposition, FolderPage } from "@/packages/folders/types";

/**
 * The Options page's door to Folders — the workshop's narrow surface over the
 * `lasso:collections` family. Unlike `src/content/collections-client.ts`
 * (which the timeline's save gesture uses and which the worker grants only a
 * handful of operations), Options may submit every operation in the family;
 * this client exposes the ones the Folders workshop actually renders: list,
 * create, rename, reorder, delete, and the two count reads a Folder row and
 * its delete confirmation need.
 *
 * No method takes an account — a Folder has no Owner, so nothing here has
 * anywhere to put one.
 */
export interface FoldersClient {
  /** Live (non-deleted) Folders, in the user's chosen order. */
  listFolders: () => Promise<Folder[]>;
  createFolder: (name: string) => Promise<Folder>;
  renameFolder: (folderId: string, name: string) => Promise<void>;
  /** The new order. A Folder absent from the list keeps its relative position. */
  reorderFolders: (folderIds: string[]) => Promise<void>;
  deleteFolder: (folderId: string, disposition: FolderDisposition) => Promise<void>;
  /** This Folder's membership count — O(1), cheap enough for every row. */
  countFolder: (folderId: string) => Promise<number>;
  /**
   * The same count, plus how many of those posts another live Folder also
   * holds — O(posts-in-folder). The delete confirmation is its sole consumer;
   * nothing else may call this per row.
   */
  countFolderForDelete: (folderId: string) => Promise<FolderCounts>;
  countFolders: () => Promise<Record<string, number>>;
  /** The deduped, global summary: live Folder count and distinct Saved-Post total. */
  counts: () => Promise<CollectionCounts>;
  /** One bounded page of a Folder's Saved Posts. `cursor` null for the first page. */
  readFolderPage: (folderId: string, limit: number, cursor: string | null) => Promise<FolderPage>;
  /** Ask the worker to reconcile the optional account-free replica now. */
  syncNow: () => Promise<CollectionReplicaStatus>;
  /** The worker's current account-free replica outcome, without starting work. */
  replicaStatus: () => Promise<CollectionReplicaStatus>;
}

const TYPE = "lasso:collections";

const LOCAL_ONLY_REPLICA_STATUS: CollectionReplicaStatus = {
  state: "local-only",
  updatedAt: null,
  error: null,
  conflicts: 0,
};

/** A fence minted per write, exactly like the content-script client. */
async function token(): Promise<CacheObservation> {
  const response = await requestCollections({ type: TYPE, operation: "begin" });
  return "token" in response ? response.token : unexpectedResponse();
}

function unexpectedResponse(): never {
  throw new Error("Unexpected collections response");
}

/**
 * What a non-extension host gets instead of a wire error — no chrome.runtime
 * to send through, so every read answers empty or zero and every write is a
 * harmless no-op. Mirrors `NullCollectionStore`'s own philosophy (ADR-0013):
 * a host with no database behaves as if the feature were absent, never
 * broken. Production Options always has a real runtime; this path exists for
 * tests and the design-card generator, which render `OptionsApp` bare.
 */
function createInertFoldersClient(): FoldersClient {
  return {
    async listFolders() {
      return [];
    },
    async createFolder(name) {
      const now = Date.now();
      return {
        folderId: "fld_00000000000000000000",
        name,
        sortIndex: 0,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
    },
    async renameFolder() {},
    async reorderFolders() {},
    async deleteFolder() {},
    async countFolder() {
      return 0;
    },
    async countFolderForDelete() {
      return { count: 0, shared: 0 };
    },
    async countFolders() {
      return {};
    },
    async counts() {
      return { folders: 0, savedPosts: 0 };
    },
    async readFolderPage() {
      return { posts: [], nextCursor: null };
    },
    async syncNow() {
      return LOCAL_ONLY_REPLICA_STATUS;
    },
    async replicaStatus() {
      return LOCAL_ONLY_REPLICA_STATUS;
    },
  };
}

function createWorkerFoldersClient(): FoldersClient {
  return {
    async listFolders() {
      const response = await requestCollections({
        type: TYPE,
        operation: "list-folders",
        includeDeleted: false,
      });
      return "folders" in response ? response.folders : unexpectedResponse();
    },

    async createFolder(name) {
      const response = await requestCollections({
        type: TYPE,
        operation: "create-folder",
        name,
        token: await token(),
      });
      return "folder" in response ? response.folder : unexpectedResponse();
    },

    async renameFolder(folderId, name) {
      await requestCollections({
        type: TYPE,
        operation: "rename-folder",
        folderId,
        name,
        token: await token(),
      });
    },

    async reorderFolders(folderIds) {
      await requestCollections({
        type: TYPE,
        operation: "reorder-folders",
        folderIds,
        token: await token(),
      });
    },

    async deleteFolder(folderId, disposition) {
      await requestCollections({
        type: TYPE,
        operation: "delete-folder",
        folderId,
        disposition,
        token: await token(),
      });
    },

    async countFolder(folderId) {
      const response = await requestCollections({
        type: TYPE,
        operation: "count-folder",
        folderId,
      });
      return "count" in response ? response.count : unexpectedResponse();
    },

    async countFolderForDelete(folderId) {
      const response = await requestCollections({
        type: TYPE,
        operation: "count-folder-shared",
        folderId,
      });
      if (!("count" in response) || !("shared" in response)) return unexpectedResponse();
      return { count: response.count, shared: response.shared };
    },

    async countFolders() {
      const response = await requestCollections({
        type: TYPE,
        operation: "count-folders",
      });
      return "folderCounts" in response ? response.folderCounts : unexpectedResponse();
    },

    async counts() {
      const response = await requestCollections({ type: TYPE, operation: "counts" });
      return "counts" in response ? response.counts : unexpectedResponse();
    },

    async readFolderPage(folderId, limit, cursor) {
      const response = await requestCollections({
        type: TYPE,
        operation: "read-folder-page",
        folderId,
        limit,
        cursor,
      });
      return "page" in response ? response.page : unexpectedResponse();
    },

    async syncNow() {
      const response = await requestCollections({
        type: TYPE,
        operation: "sync-now",
      });
      return "replicaStatus" in response ? response.replicaStatus : unexpectedResponse();
    },

    async replicaStatus() {
      const response = await requestCollections({
        type: TYPE,
        operation: "replica-status",
      });
      return "replicaStatus" in response ? response.replicaStatus : unexpectedResponse();
    },
  };
}

export function createFoldersClient(): FoldersClient {
  return hasWorkerTransport() ? createWorkerFoldersClient() : createInertFoldersClient();
}
