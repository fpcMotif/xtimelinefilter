import { isRecord } from "@/core/is-record";

export interface StorageChangedMessage {
  type: "lasso:storage-changed";
  area: "local" | "sync";
  key: string;
  oldValue: unknown;
  newValue: unknown;
}

export function isStorageChangedMessage(msg: unknown): msg is StorageChangedMessage {
  if (!isRecord(msg)) return false;
  return (
    msg.type === "lasso:storage-changed" &&
    (msg.area === "local" || msg.area === "sync") &&
    typeof msg.key === "string" &&
    ((msg.area === "local" &&
      (msg.key === "lasso:settings" || msg.key === "lasso:mirror-status")) ||
      (msg.area === "sync" && msg.key === "lasso:filter")) &&
    "oldValue" in msg &&
    "newValue" in msg
  );
}
