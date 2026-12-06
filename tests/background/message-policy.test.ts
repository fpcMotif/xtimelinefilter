import { describe, expect, it } from "bun:test";

import { canHandleMessage, COLLECTIONS_CAPABILITY_POLICY } from "@/background/message-policy";
import type { SenderCapability } from "@/background/message-sender";
import { COLLECTIONS_OPERATIONS, type CollectionsOperation } from "@/core/protocol/collections";

const ALL_CAPABILITIES: readonly SenderCapability[] = [
  "options",
  "popup",
  "x-content",
  "social-content",
  "unknown",
];

const allowed = (capability: SenderCapability, message: unknown): void =>
  expect(canHandleMessage(capability, message)).toBe(true);

const denied = (capability: SenderCapability, message: unknown): void =>
  expect(canHandleMessage(capability, message)).toBe(false);

describe("runtime message capability policy", () => {
  it("gives Options full settings, Filter, replay, cache listing, and Privacy clear", () => {
    for (const message of [
      { type: "lasso:clear-data" },
      { type: "lasso:settings", operation: "read" },
      { type: "lasso:settings", operation: "patch", patch: { backend: "graphql" } },
      { type: "lasso:filter", operation: "read" },
      { type: "lasso:filter", operation: "command" },
      { type: "lasso:coach", command: { kind: "replay-intro" } },
      { type: "lasso:list-cache", operation: "all" },
    ]) {
      allowed("options", message);
    }

    denied("options", { type: "lasso:coach", command: { kind: "record-assign" } });
    denied("options", { type: "lasso:list-cache", operation: "commit" });
    denied("options", { type: "lasso:mirror-status", operation: "report" });
  });

  it("limits X content to its runtime domain commands and three settings fields", () => {
    for (const message of [
      { type: "lasso:settings", operation: "read" },
      {
        type: "lasso:settings",
        operation: "patch",
        patch: { defaultList: null, defaultListId: null, pillPosition: { x: 1 } },
      },
      { type: "lasso:filter", operation: "command" },
      { type: "lasso:coach", command: { kind: "try-show-tip" } },
      { type: "lasso:list-cache", operation: "begin" },
      { type: "lasso:list-usage", operation: "record" },
      { type: "lasso:mirror-status", operation: "report" },
      { type: "lasso:graphql-catalog", operation: "commit" },
      { type: "lasso:badge", count: 1 },
      { type: "lasso:state", state: "awake" },
    ]) {
      allowed("x-content", message);
    }

    denied("x-content", { type: "lasso:clear-data" });
    denied("x-content", {
      type: "lasso:settings",
      operation: "patch",
      patch: { backend: "graphql" },
    });
    denied("x-content", { type: "lasso:coach", command: { kind: "replay-intro" } });
    denied("x-content", { type: "lasso:list-cache", operation: "all" });
    // The page saves and browses Folders but renders no count: the popup's
    // summary read is refused here (ticket #74).
    denied("x-content", { type: "lasso:collections", operation: "counts" });
  });

  it("gives the popup Filter read/commands, Settings read, Mirror read, and the collections counts summary", () => {
    allowed("popup", { type: "lasso:filter", operation: "read" });
    allowed("popup", { type: "lasso:filter", operation: "command" });
    allowed("popup", { type: "lasso:settings", operation: "read" });
    allowed("popup", { type: "lasso:mirror-status", operation: "read" });
    allowed("popup", { type: "lasso:collections", operation: "counts" });
    denied("popup", { type: "lasso:settings", operation: "patch", patch: {} });
    denied("popup", { type: "lasso:mirror-status", operation: "report" });
    denied("popup", { type: "lasso:list-cache", operation: "all" });
    denied("popup", { type: "lasso:clear-data" });
  });

  it("pins collections capabilities exhaustively across every operation and all 5 sender capabilities", () => {
    // Walks every operation the family knows about and every sender capability,
    // so an operation added later must declare its exact allowed surfaces in
    // COLLECTIONS_CAPABILITY_POLICY and in this independent pin table.
    const POPUP_ALLOWED: readonly CollectionsOperation[] = ["counts"];
    const CONTENT_ALLOWED: readonly CollectionsOperation[] = [
      "begin",
      "list-folders",
      "folders-holding",
      "create-folder",
      "save-post",
      "save-to-default-folder",
      "remove-from-folder",
      "delete-saved-post",
    ];
    const expectedAllowed: Record<SenderCapability, (op: CollectionsOperation) => boolean> = {
      options: () => true,
      popup: (op) => POPUP_ALLOWED.includes(op),
      "x-content": (op) => CONTENT_ALLOWED.includes(op),
      "social-content": (op) => CONTENT_ALLOWED.includes(op),
      unknown: () => false,
    };

    expect(new Set(Object.keys(COLLECTIONS_CAPABILITY_POLICY))).toEqual(
      new Set(COLLECTIONS_OPERATIONS),
    );
    expect(Object.keys(COLLECTIONS_CAPABILITY_POLICY)).toHaveLength(COLLECTIONS_OPERATIONS.length);

    for (const operation of COLLECTIONS_OPERATIONS) {
      const message = { type: "lasso:collections", operation };
      for (const capability of ALL_CAPABILITIES) {
        const expected = expectedAllowed[capability](operation);
        expect(canHandleMessage(capability, message), `${capability}:${operation}`).toBe(expected);
        expect(
          COLLECTIONS_CAPABILITY_POLICY[operation].includes(capability),
          `policy:${capability}:${operation}`,
        ).toBe(expected);
      }
    }

    // Unknown collections operations are denied across all 5 capabilities, including options.
    for (const capability of ALL_CAPABILITIES) {
      denied(capability, { type: "lasso:collections", operation: "not-a-real-operation" });
    }
  });

  it("limits social content to the Folder save surface", () => {
    denied("social-content", { type: "lasso:settings", operation: "read" });
    denied("social-content", { type: "lasso:filter", operation: "read" });
  });

  it("fails closed for unknown senders, routes, operations, and malformed inputs", () => {
    for (const message of [
      null,
      [],
      {},
      { type: "unknown" },
      { type: "lasso:filter", operation: "erase" },
      { type: "lasso:settings", operation: "patch", patch: null },
    ]) {
      denied("unknown", message);
    }
  });

  it("rejects content patches and Coach commands without their required records", () => {
    denied("x-content", { type: "lasso:settings", operation: "patch", patch: null });
    denied("options", { type: "lasso:coach", command: null });
  });
});
