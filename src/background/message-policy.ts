import type { SenderCapability } from "@/background/message-sender";
import { COLLECTIONS_OPERATIONS, type CollectionsOperation } from "@/core/protocol/collections";

type Message = Record<string, unknown>;

const isMessage = (value: unknown): value is Message =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const operationIs = (message: Message, ...operations: string[]): boolean =>
  typeof message.operation === "string" && operations.includes(message.operation);

const coachKind = (message: Message): unknown =>
  isMessage(message.command) ? message.command.kind : undefined;

const contentSettingsPatch = (message: Message): boolean => {
  if (!isMessage(message.patch)) return false;
  return Object.keys(message.patch).every(
    (key) => key === "defaultList" || key === "defaultListId" || key === "pillPosition",
  );
};

const OPTIONS_ONLY: readonly SenderCapability[] = ["options"];
const OPTIONS_AND_POPUP: readonly SenderCapability[] = ["options", "popup"];
const OPTIONS_AND_CONTENT: readonly SenderCapability[] = ["options", "x-content", "social-content"];

/**
 * Compile-time exhaustive capability matrix for `lasso:collections`.
 *
 * Every operation must explicitly declare its allowed surfaces via one of the
 * shared surface sets above rather than falling through to an implicit default.
 * Adding a new `CollectionsOperation` is a TypeScript compile error here until
 * its exact allowed surfaces are declared deliberately.
 *
 * Options runs the Folders workshop, so it may submit everything. The popup only
 * renders a count. Top-level x.com and social content run the save gesture and
 * its picker: they list Folders, ask which hold a post, create a Folder inline,
 * save and unsave — and deliberately get NO count read, because nothing in the
 * page shows one.
 */
export const COLLECTIONS_CAPABILITY_POLICY: Record<
  CollectionsOperation,
  readonly SenderCapability[]
> = {
  // `begin` is granted to content because content WRITES: every write carries a
  // Clear fence, and the token has to be minted at the start of the gesture — a
  // token minted worker-side at write time would always be current and fence nothing.
  begin: OPTIONS_AND_CONTENT,
  "list-folders": OPTIONS_AND_CONTENT,
  "folders-holding": OPTIONS_AND_CONTENT,
  "create-folder": OPTIONS_AND_CONTENT,
  "rename-folder": OPTIONS_ONLY,
  "reorder-folders": OPTIONS_ONLY,
  "delete-folder": OPTIONS_ONLY,
  "save-post": OPTIONS_AND_CONTENT,
  "save-to-default-folder": OPTIONS_AND_CONTENT,
  "remove-from-folder": OPTIONS_AND_CONTENT,
  "delete-saved-post": OPTIONS_AND_CONTENT,
  "get-saved-post": OPTIONS_ONLY,
  "set-note": OPTIONS_ONLY,
  "set-tags": OPTIONS_ONLY,
  "record-bookmark-evidence": OPTIONS_ONLY,
  "list-bookmark-evidence": OPTIONS_ONLY,
  "count-folder": OPTIONS_ONLY,
  "count-folder-shared": OPTIONS_ONLY,
  "count-folders": OPTIONS_ONLY,
  counts: OPTIONS_AND_POPUP,
  "read-folder-page": OPTIONS_ONLY,
  "sync-now": OPTIONS_ONLY,
  "replica-status": OPTIONS_ONLY,
};

function collectionsCapability(capability: SenderCapability, message: Message): boolean {
  // Typed against the family's own operation list, so an operation this build
  // does not know is denied outright, including for Options, rather than
  // reaching a handler that has no case for it.
  const operation = COLLECTIONS_OPERATIONS.find((name) => name === message.operation);
  if (operation === undefined) return false;
  return COLLECTIONS_CAPABILITY_POLICY[operation].includes(capability);
}

/**
 * Directional runtime capability policy. Shape guards still validate each
 * accepted request; this layer decides which extension surface may submit it.
 */
export function canHandleMessage(capability: SenderCapability, value: unknown): boolean {
  if (!isMessage(value) || typeof value.type !== "string") return false;

  switch (value.type) {
    case "lasso:clear-data":
      return capability === "options";
    case "lasso:settings":
      if (capability === "options") return operationIs(value, "read", "patch");
      if (capability === "popup") return operationIs(value, "read");
      if (capability !== "x-content") return false;
      return (
        operationIs(value, "read") || (operationIs(value, "patch") && contentSettingsPatch(value))
      );
    case "lasso:filter":
      return (
        (capability === "options" || capability === "popup" || capability === "x-content") &&
        operationIs(value, "read", "command")
      );
    case "lasso:coach":
      if (capability === "options") return coachKind(value) === "replay-intro";
      return capability === "x-content" && coachKind(value) !== "replay-intro";
    case "lasso:list-cache":
      return (
        (capability === "options" && operationIs(value, "all")) ||
        (capability === "x-content" && operationIs(value, "read", "begin", "commit"))
      );
    case "lasso:list-usage":
      return capability === "x-content" && operationIs(value, "record", "recent");
    case "lasso:mirror-status":
      return (
        (capability === "popup" && operationIs(value, "read")) ||
        (capability === "x-content" && operationIs(value, "report"))
      );
    case "lasso:collections":
      return collectionsCapability(capability, value);
    case "lasso:graphql-catalog":
      return capability === "x-content" && operationIs(value, "read", "begin", "commit");
    case "lasso:badge":
    case "lasso:state":
      return capability === "x-content";
    default:
      return false;
  }
}
