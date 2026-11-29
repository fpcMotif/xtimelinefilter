import { afterEach, describe, expect, it } from "bun:test";

import * as fc from "fast-check";

import { createCollectionsClient, type SavedByGesture } from "@/content/collections-client";
import { requestCollections } from "@/core/protocol/collections";

const TYPE = "lasso:collections";
const STATUS = "1234567890";
const FOLDER = "fld_abcdefghijklmnopqrst";

type UndoSave = (save: SavedByGesture) => Promise<void>;

interface Token {
  epoch: string;
  sequence: number;
}

const epochId = (epoch: number) => `00000000-0000-4000-8000-${String(epoch).padStart(12, "0")}`;

function clearingWorker(clearBeforeMessage: number) {
  let epoch = 0;
  let sequence = 0;
  let received = 0;
  const appliedInEpoch: number[] = [];
  const sendMessage = async (message: Record<string, unknown>) => {
    if (received === clearBeforeMessage) epoch += 1;
    received += 1;
    if (message.operation === "begin") {
      sequence += 1;
      return { ok: true, token: { epoch: epochId(epoch), sequence } };
    }
    if ((message.token as Token).epoch !== epochId(epoch)) {
      return { ok: false, error: "Privacy Clear intervened" };
    }
    appliedInEpoch.push(epoch);
    return { ok: true };
  };
  globalThis.chrome = { runtime: { sendMessage } } as unknown as typeof chrome;
  return { appliedInEpoch };
}

function oneFenceProperty(undoSave: UndoSave) {
  return fc.asyncProperty(
    fc.boolean(),
    fc.integer({ min: 0, max: 4 }),
    async (createdSavedPost, clearBeforeMessage) => {
      const worker = clearingWorker(clearBeforeMessage);
      await undoSave({ folderId: FOLDER, statusId: STATUS, createdSavedPost }).catch(() => {});
      expect(new Set(worker.appliedInEpoch).size).toBeLessThanOrEqual(1);
    },
  );
}

async function preFixUndoSave({ folderId, statusId, createdSavedPost }: SavedByGesture) {
  const token = async () =>
    ((await requestCollections({ type: TYPE, operation: "begin" })) as { token: Token }).token;
  await requestCollections({
    type: TYPE,
    operation: "remove-from-folder",
    folderId,
    statusId,
    token: await token(),
  });
  if (createdSavedPost) {
    await requestCollections({
      type: TYPE,
      operation: "delete-saved-post",
      statusId,
      token: await token(),
    });
  }
}

afterEach(() => {
  globalThis.chrome = { storage: globalThis.chrome?.storage } as unknown as typeof chrome;
});

describe("bug eadd39d: one undo gesture is one fence", () => {
  it("a Privacy Clear at any point never lets one undo write on both sides of the Clear", async () => {
    const client = createCollectionsClient();
    await fc.assert(
      oneFenceProperty((save) => client.undoSave(save)),
      { numRuns: 50 },
    );
  });

  it("red proof: the property fails against the pre-fix undo that minted a token per leg", async () => {
    await expect(fc.assert(oneFenceProperty(preFixUndoSave), { numRuns: 50 })).rejects.toThrow();
  });
});
