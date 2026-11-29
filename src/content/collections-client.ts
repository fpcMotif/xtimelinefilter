import type { CacheObservation } from "@/core/cache-observation";
import { requestCollections, type DefaultSaveOutcome } from "@/core/protocol/collections";
import type { Folder, PostCapture, SaveOutcome } from "@/packages/folders/types";

/**
 * The page's narrow door to Folders. Every call is one worker round-trip: the
 * content script never reads the default-Folder setting or lists Folders to
 * decide where to file — the worker resolves that inside one operation, so two
 * fast presses cannot race into two Folders.
 *
 * No method takes an account, and none is available to pass: a Folder has no
 * Owner, so the gesture fires identically on every X account and with none.
 */
export interface CollectionsClient {
  /** Resolve the default Folder and file this post into it. */
  saveToDefaultFolder: (capture: PostCapture) => Promise<DefaultSaveOutcome>;
  /** Reverse exactly what one save wrote — and nothing it did not. */
  undoSave: (save: SavedByGesture) => Promise<void>;
  /** Live (non-deleted) Folders for the Folder Picker. */
  listFolders: () => Promise<Folder[]>;
  /** Which Folders already hold this post (so the picker can mark them). */
  foldersHolding: (statusId: string) => Promise<string[]>;
  /** File this post into a specific Folder. */
  saveToFolder: (
    folderId: string,
    capture: PostCapture,
  ) => Promise<SaveOutcome & { createdSavedPost: boolean }>;
}

/** What a single save gesture created, which is all Undo may take back. */
export interface SavedByGesture {
  folderId: string;
  statusId: string;
  /** True only when THIS gesture minted the Saved Post row. */
  createdSavedPost: boolean;
}

const TYPE = "lasso:collections";

/**
 * A fence minted at the start of each gesture, refused if Clear intervenes.
 *
 * `requestCollections` already checks each response against the operation's
 * exact key set and throws before returning. The `in` checks here narrow its
 * union return type, and their throws cannot fire for a valid reply.
 */
async function token(): Promise<CacheObservation> {
  const response = await requestCollections({ type: TYPE, operation: "begin" });
  if (!("token" in response)) throw new Error("Invalid collections response");
  return response.token;
}

export function createCollectionsClient(): CollectionsClient {
  return {
    async saveToDefaultFolder(capture) {
      const response = await requestCollections({
        type: TYPE,
        operation: "save-to-default-folder",
        capture,
        token: await token(),
      });
      if (!("defaultSave" in response)) throw new Error("Invalid collections response");
      return response.defaultSave;
    },

    async undoSave({ folderId, statusId, createdSavedPost }) {
      // ONE fence for the whole undo. Both legs are a single gesture, so minting
      // a second token would not only cost a round-trip — it could put the two
      // legs on opposite sides of a Privacy Clear, unfiling the post but leaving
      // it behind.
      const fence = await token();
      // Unfile first. Deleting the post would take its Folder rows with it,
      // including rows in Folders this gesture never touched.
      await requestCollections({
        type: TYPE,
        operation: "remove-from-folder",
        folderId,
        statusId,
        token: fence,
      });
      // The post itself goes only when this gesture minted it: a post already
      // saved elsewhere keeps its other Folder rows, note, tags and captured-at.
      if (createdSavedPost) {
        await requestCollections({
          type: TYPE,
          operation: "delete-saved-post",
          statusId,
          token: fence,
        });
      }
    },

    async listFolders() {
      const response = await requestCollections({
        type: TYPE,
        operation: "list-folders",
        includeDeleted: false,
      });
      if (!("folders" in response)) throw new Error("Invalid collections response");
      return response.folders;
    },

    async foldersHolding(statusId) {
      const response = await requestCollections({
        type: TYPE,
        operation: "folders-holding",
        statusId,
      });
      if (!("folderIds" in response)) throw new Error("Invalid collections response");
      return response.folderIds;
    },

    async saveToFolder(folderId, capture) {
      const response = await requestCollections({
        type: TYPE,
        operation: "save-post",
        folderId,
        capture,
        token: await token(),
      });
      if (!("outcome" in response && "createdSavedPost" in response)) {
        throw new Error("Invalid collections response");
      }
      return { ...response.outcome, createdSavedPost: response.createdSavedPost };
    },
  };
}
