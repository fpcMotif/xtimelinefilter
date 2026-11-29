import type { StorageLike } from "@/core/storage-areas";

/** In-memory StorageLike, optionally seeded; mirrors the chrome.storage areas. */
export function createMemoryArea(
  seed: Record<string, unknown> = {},
): StorageLike & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...seed };
  return {
    data,
    async get(keys?: string | string[] | null) {
      if (keys == null) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    async set(items: Record<string, unknown>) {
      Object.assign(data, items);
    },
    async remove(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
    },
  };
}

type StorageChangeListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  area: string,
) => void;

interface OnChangedFake {
  addListener: (l: StorageChangeListener) => void;
  removeListener?: (l: StorageChangeListener) => void;
}

function chromeStorage(): object {
  const root: unknown = Reflect.get(globalThis, "chrome");
  if (typeof root !== "object" || root === null) throw new TypeError("chrome is not installed");
  const storage: unknown = Reflect.get(root, "storage");
  if (typeof storage !== "object" || storage === null) {
    throw new TypeError("chrome.storage is not installed");
  }
  return storage;
}

/**
 * Installs a fake chrome.storage.onChanged that auto-collects listeners, so a
 * test can `emit` a cross-context change and `restore` the previous mock.
 */
export function installOnChanged(): {
  emit: (key: string, newValue: unknown, area?: "sync" | "local", oldValue?: unknown) => void;
  restore: () => void;
} {
  const storage = chromeStorage();
  const prev: unknown = Reflect.get(storage, "onChanged");
  const listeners = new Set<StorageChangeListener>();
  const fake = {
    addListener: (l: StorageChangeListener) => listeners.add(l),
    removeListener: (l: StorageChangeListener) => listeners.delete(l),
  } satisfies OnChangedFake;
  Reflect.set(storage, "onChanged", fake);
  return {
    emit: (key, newValue, area = "sync", oldValue) => {
      for (const l of listeners) l({ [key]: { oldValue, newValue } }, area);
    },
    restore: () => {
      Reflect.set(storage, "onChanged", prev);
    },
  };
}

/** Swaps chrome.storage.onChanged for a caller-supplied fake (edge-case control), returning a restore fn. */
export function stubOnChanged(impl: Partial<OnChangedFake>): () => void {
  const storage = chromeStorage();
  const prev: unknown = Reflect.get(storage, "onChanged");
  Reflect.set(storage, "onChanged", impl);
  return () => {
    Reflect.set(storage, "onChanged", prev);
  };
}
