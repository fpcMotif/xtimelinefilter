import { beforeEach, describe, expect, it } from "bun:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createDataLifecycle } from "@/background/data-lifecycle";
import type { CacheObservation } from "@/core/cache-observation";
import type {
  CollectionsRequest,
  CollectionsSuccess,
  DefaultSaveOutcome,
} from "@/core/protocol/collections";
import { ALWAYS_ASK } from "@/core/settings-domain";
import { SEEDED_FOLDER_NAME } from "@/core/strings";
import { createCollectionStore } from "@/packages/folders";
import type { Folder, PostCapture } from "@/packages/folders/types";

import { createMemoryArea } from "../helpers/chrome-fake";

const TYPE = "lasso:collections";
const STATUS = "1234567890";

const tokenOf = (response: CollectionsSuccess): CacheObservation => {
  if ("token" in response) return response.token;
  throw new TypeError("expected a token response");
};

const folderReply = (response: CollectionsSuccess): { folder: Folder } => {
  if ("folder" in response) return { folder: response.folder };
  throw new TypeError("expected a folder response");
};

const foldersReply = (response: CollectionsSuccess): { folders: Folder[] } => {
  if ("folders" in response) return { folders: response.folders };
  throw new TypeError("expected a folders response");
};

const defaultSaveOf = (response: CollectionsSuccess): DefaultSaveOutcome => {
  if ("defaultSave" in response) return response.defaultSave;
  throw new TypeError("expected a default-save response");
};

const capture = (statusId: string | null = STATUS): PostCapture => ({
  statusId,
  permalink: statusId ? `https://x.com/jack/status/${statusId}` : null,
  media: [],
});

/**
 * The compound save, driven through the worker. `currentOwner` is deliberately
 * absent from every seam here: nothing on this path may read the signed-in X
 * account, so there is nothing to inject.
 */
function worker() {
  const local = createMemoryArea();
  const indexedDB = new IDBFactory();
  const lifecycle = createDataLifecycle(local, createMemoryArea(), () => "mirror-id", {
    open: () => createCollectionStore({ indexedDB, keyRange: IDBKeyRange }),
  });
  const run = (request: CollectionsRequest) => lifecycle.collections(request);
  const token = async () => tokenOf(await run({ type: TYPE, operation: "begin" }));
  const save = async (post: PostCapture = capture()) =>
    defaultSaveOf(
      await run({
        type: TYPE,
        operation: "save-to-default-folder",
        capture: post,
        token: await token(),
      }),
    );
  return { lifecycle, run, token, save };
}

describe("the default Folder's three states", () => {
  let w: ReturnType<typeof worker>;
  beforeEach(() => {
    w = worker();
  });

  it("(a) files into the named Folder when one is set", async () => {
    const created = folderReply(
      await w.run({
        type: TYPE,
        operation: "create-folder",
        name: "Research",
        token: await w.token(),
      }),
    );
    await w.lifecycle.patchSettings({ defaultFolderId: created.folder.folderId });

    expect(await w.save()).toEqual({
      status: "saved",
      saved: "created",
      createdSavedPost: true,
      folderId: created.folder.folderId,
      folderName: "Research",
      statusId: STATUS,
    });
  });

  it("(b) files nothing when the user explicitly chose always-ask", async () => {
    await w.lifecycle.patchSettings({ defaultFolderId: ALWAYS_ASK });

    expect(await w.save()).toEqual({ status: "ask" });
    // Neither the seed path nor the adopt-first path may fire in this state.
    expect(await w.run({ type: TYPE, operation: "counts" })).toEqual({
      counts: { folders: 0, savedPosts: 0 },
    });
    expect((await w.lifecycle.readSettings()).defaultFolderId).toBe(ALWAYS_ASK);
  });

  it("(c) seeds one Folder named Saved when never set and the store is empty", async () => {
    const outcome = await w.save();
    expect(outcome).toMatchObject({ status: "saved", folderName: SEEDED_FOLDER_NAME });

    const folders = foldersReply(
      await w.run({
        type: TYPE,
        operation: "list-folders",
        includeDeleted: false,
      }),
    );
    expect(folders.folders.map((f) => f.name)).toEqual([SEEDED_FOLDER_NAME]);
    // The choice is adopted, so the next press does not resolve again.
    expect((await w.lifecycle.readSettings()).defaultFolderId).toBe(folders.folders[0]?.folderId);
  });

  it("(c) adopts the first Folder in sort order rather than seeding a second", async () => {
    for (const name of ["A", "B"]) {
      await w.run({ type: TYPE, operation: "create-folder", name, token: await w.token() });
    }
    expect(await w.save()).toMatchObject({ folderName: "A" });
    expect(await w.run({ type: TYPE, operation: "counts" })).toEqual({
      counts: { folders: 2, savedPosts: 1 },
    });
  });

  it("(c) resolves silently when the setting names a Folder id no live Folder carries", async () => {
    await w.run({ type: TYPE, operation: "create-folder", name: "A", token: await w.token() });
    await w.run({ type: TYPE, operation: "create-folder", name: "B", token: await w.token() });
    // Patched directly, never through delete-folder — which clears the
    // nomination itself, so that path can never reach this state. A synced
    // settings field can still carry a dangling id this way: another device
    // deletes the named Folder after this one already patched the nomination.
    await w.lifecycle.patchSettings({ defaultFolderId: "fld_goneaaaaaaaaaaaaaaaa" });

    // Dangling resolves exactly like never-set: adopts the first live Folder
    // in sort order rather than failing the gesture or seeding a second one.
    const outcome = await w.save();
    expect(outcome).toMatchObject({ status: "saved", folderName: "A" });
    // Re-adopts the Folder it actually resolved to, not the dangling id.
    expect((await w.lifecycle.readSettings()).defaultFolderId).not.toBe("fld_goneaaaaaaaaaaaaaaaa");
  });
});

describe("the compound save is one operation", () => {
  it("yields one Folder and one Folder row for two presses on a fresh install", async () => {
    const w = worker();
    // Dispatched back to back before the first resolves. The worker's serialized
    // queue is what makes seed-adopt-file atomic; a content script that read the
    // setting and then wrote could not do this.
    const [first, second] = await Promise.all([w.save(), w.save()]);

    expect(await w.run({ type: TYPE, operation: "counts" })).toEqual({
      counts: { folders: 1, savedPosts: 1 },
    });
    expect(first.status).toBe("saved");
    expect(second.status).toBe("saved");
    // One of them created the row; the other found it already there.
    const outcomes = [first, second].map((o) => (o.status === "saved" ? o.saved : o.status));
    expect(outcomes.toSorted()).toEqual(["already-there", "created"]);
  });

  it("reports already-there without writing, keeping captured-at, note and tags", async () => {
    const w = worker();
    const first = await w.save();
    if (first.status !== "saved") throw new Error("expected a save");
    await w.run({
      type: TYPE,
      operation: "set-note",
      statusId: STATUS,
      note: "why",
      token: await w.token(),
    });
    const before = await w.run({ type: TYPE, operation: "get-saved-post", statusId: STATUS });

    expect(await w.save()).toEqual({ ...first, saved: "already-there", createdSavedPost: false });
    expect(await w.run({ type: TYPE, operation: "get-saved-post", statusId: STATUS })).toEqual(
      before,
    );
    expect(await w.run({ type: TYPE, operation: "counts" })).toEqual({
      counts: { folders: 1, savedPosts: 1 },
    });
  });

  it("says createdSavedPost is false when the post is already saved elsewhere", async () => {
    const w = worker();
    const other = folderReply(
      await w.run({
        type: TYPE,
        operation: "create-folder",
        name: "Other",
        token: await w.token(),
      }),
    );
    await w.run({
      type: TYPE,
      operation: "save-post",
      folderId: other.folder.folderId,
      capture: capture(),
      token: await w.token(),
    });
    const target = folderReply(
      await w.run({
        type: TYPE,
        operation: "create-folder",
        name: "Target",
        token: await w.token(),
      }),
    );
    await w.lifecycle.patchSettings({ defaultFolderId: target.folder.folderId });

    // A new Folder row, but the Saved Post already existed — so Undo must not
    // remove it.
    expect(await w.save()).toMatchObject({ saved: "created", createdSavedPost: false });
  });

  it("rejects a capture with no durable identity, writing nothing", async () => {
    const w = worker();
    expect(await w.save(capture(null))).toEqual({ status: "unsavable" });
    expect(await w.run({ type: TYPE, operation: "counts" })).toEqual({
      counts: { folders: 0, savedPosts: 0 },
    });
  });

  it("stores a partial capture: missing text, author and posted-at still save", async () => {
    const w = worker();
    expect(await w.save({ statusId: STATUS, permalink: null, media: [] })).toMatchObject({
      status: "saved",
    });
  });
});

describe("deleting the Folder nominated as default", () => {
  it("resets the nomination to never-set, in the same delete operation", async () => {
    const w = worker();
    const created = folderReply(
      await w.run({
        type: TYPE,
        operation: "create-folder",
        name: "Research",
        token: await w.token(),
      }),
    );
    await w.lifecycle.patchSettings({ defaultFolderId: created.folder.folderId });

    await w.run({
      type: TYPE,
      operation: "delete-folder",
      folderId: created.folder.folderId,
      disposition: "keep-posts",
      token: await w.token(),
    });

    // Never-set, not a dangling id: the next compound save resolves silently
    // (seeds a fresh Folder) rather than naming a Folder that no longer exists.
    expect((await w.lifecycle.readSettings()).defaultFolderId).toBeUndefined();
    expect(await w.save()).toMatchObject({ status: "saved", folderName: SEEDED_FOLDER_NAME });
  });

  it("never turns the nomination into the explicit always-ask marker", async () => {
    const w = worker();
    const created = folderReply(
      await w.run({
        type: TYPE,
        operation: "create-folder",
        name: "Research",
        token: await w.token(),
      }),
    );
    await w.lifecycle.patchSettings({ defaultFolderId: created.folder.folderId });

    await w.run({
      type: TYPE,
      operation: "delete-folder",
      folderId: created.folder.folderId,
      disposition: "delete-orphaned-posts",
      token: await w.token(),
    });

    // Distinct from a user who explicitly asked to be asked: that state must
    // resolve to "ask", never-set must resolve silently.
    expect((await w.lifecycle.readSettings()).defaultFolderId).not.toBe(ALWAYS_ASK);
    expect(await w.save()).toMatchObject({ status: "saved" });
  });

  it("leaves an unrelated nomination untouched when a different Folder is deleted", async () => {
    const w = worker();
    const kept = folderReply(
      await w.run({
        type: TYPE,
        operation: "create-folder",
        name: "Keep",
        token: await w.token(),
      }),
    );
    const other = folderReply(
      await w.run({
        type: TYPE,
        operation: "create-folder",
        name: "Other",
        token: await w.token(),
      }),
    );
    await w.lifecycle.patchSettings({ defaultFolderId: kept.folder.folderId });

    await w.run({
      type: TYPE,
      operation: "delete-folder",
      folderId: other.folder.folderId,
      disposition: "keep-posts",
      token: await w.token(),
    });

    expect((await w.lifecycle.readSettings()).defaultFolderId).toBe(kept.folder.folderId);
  });

  it("leaves the explicit always-ask marker alone when an unrelated Folder is deleted", async () => {
    const w = worker();
    const other = folderReply(
      await w.run({
        type: TYPE,
        operation: "create-folder",
        name: "Other",
        token: await w.token(),
      }),
    );
    await w.lifecycle.patchSettings({ defaultFolderId: ALWAYS_ASK });

    await w.run({
      type: TYPE,
      operation: "delete-folder",
      folderId: other.folder.folderId,
      disposition: "keep-posts",
      token: await w.token(),
    });

    expect((await w.lifecycle.readSettings()).defaultFolderId).toBe(ALWAYS_ASK);
  });
});

describe("the default Folder carries no X account", () => {
  it("persists a bare folder-id string, never an owner-qualified tuple", async () => {
    const w = worker();
    await w.save();
    const stored = (await w.lifecycle.readSettings()).defaultFolderId;
    // `defaultList` is an {ownerUserId, listId} tuple that no-ops on the wrong
    // account. This is deliberately not that.
    expect(typeof stored).toBe("string");
    expect(stored).toMatch(/^fld_[0-9a-v]{20}$/);
  });

  it("files the same post into the same Folder however the request is repeated", async () => {
    const w = worker();
    const first = await w.save();
    if (first.status !== "saved") throw new Error("expected a save");
    // There is no account seam to vary — the request carries none — so repeating
    // the gesture is the strongest form of this the layer can state.
    for (let i = 0; i < 3; i++) {
      expect(await w.save()).toMatchObject({
        folderId: first.folderId,
        saved: "already-there",
      });
    }
    expect(await w.run({ type: TYPE, operation: "counts" })).toEqual({
      counts: { folders: 1, savedPosts: 1 },
    });
  });
});
