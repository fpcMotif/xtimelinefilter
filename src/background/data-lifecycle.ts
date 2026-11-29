import {
  createCollections,
  defaultCollectionStore,
  defaultDatabaseDestroyer,
  type CollectionReplicaConnection,
  type CollectionReplicaRemoteFactory,
  type CollectionStoreFactory,
  type DatabaseDestroyer,
} from "@/background/data-lifecycle/collections";
import {
  isCoachCommand,
  transitionCoach,
  type CoachCommand,
  type CoachCommandResult,
} from "@/core/coach-domain";
import {
  applyFilterCommand,
  defaultFilterState,
  normalizeFilterState,
  type FilterCommand,
} from "@/core/filter-domain";
import type { FilterCommandResult, FilterState } from "@/core/filter-types";
import { LIST_USAGE_PREFIX } from "@/core/list-usage";
import { parseMirrorStatus } from "@/core/mirror-status";
import type {
  GraphqlCatalogRequest,
  GraphqlCatalogSuccess,
  ListCacheRequest,
  ListCacheSuccess,
  ListUsageRequest,
  ListUsageSuccess,
  MirrorStatusRequest,
  MirrorStatusSuccess,
} from "@/core/protocol";
import type { CollectionsRequest, CollectionsSuccess } from "@/core/protocol/collections";
import { isXId } from "@/core/protocol/x-id";
import { sameValue } from "@/core/same-value";
import type { LassoSettings, SettingsPatch } from "@/core/settings-domain";
import type { StorageLike } from "@/core/storage-areas";
import type { ClearLassoDataResult } from "@/core/storage-clear";
import { STORAGE_KEYS } from "@/core/storage-keys";

import { createObservedXCache } from "./data-lifecycle/observed-x-cache";
import { erasePrivateData } from "./data-lifecycle/privacy-erase";
import { createSettingsAuthority } from "./data-lifecycle/settings-authority";
import { serializeWorkerStorage } from "./storage-queue";

let fallbackEpochSequence = 0;
const cacheUuid = (): string => {
  const generated = globalThis.crypto?.randomUUID?.();
  if (typeof generated === "string") return generated;
  fallbackEpochSequence = (fallbackEpochSequence + 1) % 0xffff_ffff;
  return `00000000-0000-4000-8000-${fallbackEpochSequence.toString(16).padStart(12, "0")}`;
};

/** How the worker opens and destroys its collections database. */
export interface CollectionsDatabaseDeps {
  open?: CollectionStoreFactory;
  destroy?: DatabaseDestroyer;
  replica?: CollectionReplicaRemoteFactory;
}

export interface DataLifecycle {
  migrate: () => Promise<boolean>;
  readSettings: () => Promise<LassoSettings>;
  patchSettings: (patch: SettingsPatch) => Promise<LassoSettings>;
  readFilter: (defaultLanguages: readonly string[]) => Promise<FilterState>;
  commandFilter: (
    command: FilterCommand,
    defaultLanguages: readonly string[],
  ) => Promise<FilterCommandResult>;
  runCoach: (command: CoachCommand) => Promise<CoachCommandResult>;
  listCache: (request: ListCacheRequest) => Promise<ListCacheSuccess>;
  listUsage: (request: ListUsageRequest) => Promise<ListUsageSuccess>;
  mirrorStatus: (request: MirrorStatusRequest) => Promise<MirrorStatusSuccess>;
  graphqlCatalog: (request: GraphqlCatalogRequest) => Promise<GraphqlCatalogSuccess>;
  collections: (request: CollectionsRequest) => Promise<CollectionsSuccess>;
  clear: () => Promise<ClearLassoDataResult>;
}

/**
 * Public worker facade. It owns every storage queue; private seams own settings,
 * observed X caches, and privacy erase.
 */
export function createDataLifecycle(
  local: StorageLike,
  sync: StorageLike,
  createMirrorConfigId: () => string = () => globalThis.crypto.randomUUID(),
  /**
   * The collections database's lifecycle, injected together because they are one
   * decision: tests substitute an in-memory store and a no-op destroyer, and no
   * other context ever names the IndexedDB implementation.
   */
  collectionsDatabase: CollectionsDatabaseDeps = {},
): DataLifecycle {
  const serialize = <T>(operation: () => Promise<T>): Promise<T> =>
    serializeWorkerStorage(local, operation);
  const settings = createSettingsAuthority(local, sync, createMirrorConfigId);
  const replicaConnection = async (): Promise<CollectionReplicaConnection | null> => {
    const current = await settings.read();
    if (!current.convexUrl || !current.convexDeviceKey || !current.mirrorConfigId) return null;
    return {
      configurationId: current.mirrorConfigId,
      url: current.convexUrl,
      deviceKey: current.convexDeviceKey,
    };
  };
  const replica =
    collectionsDatabase.replica === undefined
      ? undefined
      : {
          connection: replicaConnection,
          // A settings read can write, so the sync body must not run it beside a patch.
          queuedConnection: () => serialize(replicaConnection),
          createRemote: collectionsDatabase.replica,
        };
  const observedXCache = createObservedXCache(local, cacheUuid);
  const collections = createCollections(
    local,
    collectionsDatabase.open ?? defaultCollectionStore,
    collectionsDatabase.destroy ?? defaultDatabaseDestroyer,
    {
      read: async () => (await settings.read()).defaultFolderId,
      adopt: async (defaultFolderId) => {
        await settings.patch({ defaultFolderId });
      },
      clear: async () => {
        await settings.patch({ defaultFolderId: undefined });
      },
    },
    replica,
  );

  const readFilter = async (defaultLanguages: readonly string[]): Promise<FilterState> => {
    const defaults = defaultFilterState(defaultLanguages);
    const raw = (await sync.get(STORAGE_KEYS.filter))[STORAGE_KEYS.filter];
    return normalizeFilterState(raw, defaults);
  };
  const commandFilter = async (
    command: FilterCommand,
    defaultLanguages: readonly string[],
  ): Promise<FilterCommandResult> => {
    // This read is intentionally inside the shared queue. A command observes
    // every accepted predecessor, including one from another extension context.
    const stored = (await sync.get(STORAGE_KEYS.filter))[STORAGE_KEYS.filter];
    const before = normalizeFilterState(stored, defaultFilterState(defaultLanguages));
    const after = applyFilterCommand(before, command);
    await sync.set({ [STORAGE_KEYS.filter]: after });
    return { state: after, written: !sameValue(stored, after) };
  };
  const runCoach = async (command: CoachCommand): Promise<CoachCommandResult> => {
    if (!isCoachCommand(command)) throw new Error("Invalid coach command");
    const raw = (await local.get(STORAGE_KEYS.coach))[STORAGE_KEYS.coach];
    const clock = Date.now();
    const now = Number.isSafeInteger(clock) && clock >= 0 ? clock : 0;
    const transition = transitionCoach(raw, command, now);
    if (transition.changed) await local.set({ [STORAGE_KEYS.coach]: transition.stored });
    return transition.result;
  };
  const listUsage = async (request: ListUsageRequest): Promise<ListUsageSuccess> => {
    const prefix = `${LIST_USAGE_PREFIX}${encodeURIComponent(request.ownerUserId)}`;
    if (request.operation === "record") {
      const key = `${prefix}:${encodeURIComponent(request.listId)}`;
      const prior = (await local.get(key))[key];
      const now = Date.now();
      const stamp = Number.isSafeInteger(now) && now >= 0 ? now : 0;
      await local.set({
        [key]:
          typeof prior === "number" && Number.isSafeInteger(prior) && prior >= stamp
            ? prior
            : stamp,
      });
      return {};
    }
    const items = await local.get(null);
    const listIds = Object.entries(items)
      .map(([key, value]) => {
        if (
          !key.startsWith(`${prefix}:`) ||
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value < 0
        ) {
          return null;
        }
        const encoded = key.slice(prefix.length + 1);
        try {
          const listId = decodeURIComponent(encoded);
          return encodeURIComponent(listId) === encoded ? { listId, at: value } : null;
        } catch {
          return null;
        }
      })
      .filter((row): row is { listId: string; at: number } => row !== null)
      .filter((row) => isXId(row.listId))
      // oxlint-disable-next-line unicorn/no-array-sort -- fresh owned array; Chrome 106 lacks toSorted().
      .sort((a, b) => b.at - a.at || a.listId.localeCompare(b.listId))
      .slice(0, request.limit)
      .map((row) => row.listId);
    return { listIds };
  };
  const mirrorStatus = async (request: MirrorStatusRequest): Promise<MirrorStatusSuccess> => {
    if (request.operation === "read") {
      return {
        status: parseMirrorStatus(
          (await local.get(STORAGE_KEYS.mirrorStatus))[STORAGE_KEYS.mirrorStatus],
        ),
      };
    }
    const current = await settings.read();
    if (current.mirrorConfigId !== request.configId) return {};
    const now = Date.now();
    await local.set({
      [STORAGE_KEYS.mirrorStatus]: {
        ok: request.ok,
        configId: request.configId,
        at: Number.isSafeInteger(now) && now >= 0 ? now : 0,
      },
    });
    return {};
  };

  let replicaGeneration = 0;
  let replicaSyncController = new AbortController();
  let replicaSyncScheduled = false;
  let replicaSyncInFlight: Promise<CollectionsSuccess> | null = null;
  let replicaSyncRequested = false;
  const invalidateReplicaSync = (): void => {
    replicaGeneration += 1;
    replicaSyncController.abort();
    replicaSyncController = new AbortController();
  };
  const runReplicaSync = (): Promise<CollectionsSuccess> => {
    replicaSyncRequested = true;
    if (replicaSyncInFlight) return replicaSyncInFlight;
    const running = (async () => {
      try {
        let response: CollectionsSuccess;
        do {
          replicaSyncRequested = false;
          const signal = replicaSyncController.signal;
          response = await collections.run(
            { type: "lasso:collections", operation: "sync-now" },
            signal,
          );
        } while (replicaSyncRequested);
        return response;
      } finally {
        replicaSyncInFlight = null;
      }
    })();
    replicaSyncInFlight = running;
    return running;
  };
  const scheduleReplicaSync = (): void => {
    if (replica === undefined || replicaSyncScheduled) return;
    replicaSyncScheduled = true;
    const generation = replicaGeneration;
    queueMicrotask(() => {
      replicaSyncScheduled = false;
      if (generation !== replicaGeneration) return;
      void runReplicaSync().catch(() => undefined);
    });
  };
  const runCollections = async (request: CollectionsRequest): Promise<CollectionsSuccess> => {
    const response = await collections.run(request);
    if (request.operation !== "begin" && "token" in request) scheduleReplicaSync();
    return response;
  };
  const runExplicitReplicaSync = async (): Promise<CollectionsSuccess> => {
    const started = await serialize(async () => ({ running: runReplicaSync() }));
    return started.running;
  };

  return {
    migrate: () => serialize(settings.migrate),
    readSettings: () => serialize(settings.read),
    patchSettings: (patch) =>
      serialize(async () => {
        const replacesReplica = "convexUrl" in patch || "convexDeviceKey" in patch;
        if (replacesReplica) {
          invalidateReplicaSync();
          replicaSyncRequested = false;
        }
        try {
          return await settings.patch(patch);
        } finally {
          if (replacesReplica) scheduleReplicaSync();
        }
      }),
    readFilter: (defaultLanguages) => serialize(() => readFilter(defaultLanguages)),
    commandFilter: (command, defaultLanguages) =>
      serialize(() => commandFilter(command, defaultLanguages)),
    runCoach: (command) => serialize(() => runCoach(command)),
    listCache: (request) => serialize(() => observedXCache.listCache(request)),
    listUsage: (request) => serialize(() => listUsage(request)),
    mirrorStatus: (request) => serialize(() => mirrorStatus(request)),
    graphqlCatalog: (request) => serialize(() => observedXCache.graphqlCatalog(request)),
    collections: (request) =>
      request.operation === "sync-now"
        ? runExplicitReplicaSync()
        : serialize(() => runCollections(request)),
    clear: () =>
      serialize(() => {
        invalidateReplicaSync();
        replicaSyncRequested = false;
        return erasePrivateData(local, sync, cacheUuid, collections.destroy);
      }),
  };
}
