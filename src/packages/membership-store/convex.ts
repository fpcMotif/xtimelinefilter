import { isRecord } from "@/core/is-record";
import type { XList } from "@/packages/x-client/types";

import type {
  CompleteCatalogSnapshot,
  MembershipHit,
  MembershipPerson,
  MembershipStore,
  MembershipSubject,
  MirrorSnapshot,
  Owner,
  OwnerCatalog,
  ObservedMembershipChanges,
  ObservedMembershipSnapshot,
} from "./types";

/** Must stay aligned with Convex's `MAX_ASSIGN_RESULTS`; this adapter batches audit writes. */
const RECORD_ASSIGN_BATCH_SIZE = 256;
const CATALOG_CACHE_TTL_MS = 30_000;

/** The Convex calls the store needs — the real ConvexClient satisfies this structurally. */
export interface ConvexCalls {
  mutation: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
  query: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
}

/** Opaque `api.membership.*` function references (kept untyped so src/ doesn't import convex/_generated). */
export interface MembershipApiRefs {
  recordAssign: unknown;
  reconcileAuthor: unknown;
  replaceCatalog: unknown;
  listsContaining: unknown;
  catalog: unknown;
}

interface CatalogList {
  listId: string;
  name: string;
  isPrivate?: boolean;
  memberCount?: number;
  lastReconciledAt?: number;
}
/** Wire shape of `api.membership.catalog`. Pinned to the backend by a compile-time
 *  guard in convex-client.ts (the only file that may see convex/_generated). */
export interface CatalogGroup {
  owner: Owner;
  lists: CatalogList[];
  lastReconciledAt?: number;
}

export type WireMembershipHit =
  | {
      listId: string;
      ownerUserId?: string;
      present: boolean;
      lastSeenAt: number;
    }
  | {
      listIds: string[];
      present: boolean;
      lastSeenAt: number;
    };

function isWireMembershipHits(value: unknown): value is WireMembershipHit[] {
  return (
    Array.isArray(value) &&
    value.every(
      (hit: unknown) =>
        isRecord(hit) &&
        typeof hit.present === "boolean" &&
        typeof hit.lastSeenAt === "number" &&
        ((typeof hit.listId === "string" &&
          (hit.ownerUserId === undefined || typeof hit.ownerUserId === "string")) ||
          (Array.isArray(hit.listIds) &&
            hit.listIds.every((id: unknown) => typeof id === "string"))),
    )
  );
}

function isCatalogGroups(value: unknown): value is CatalogGroup[] {
  return (
    Array.isArray(value) &&
    value.every(
      (group: unknown) =>
        isRecord(group) &&
        isRecord(group.owner) &&
        typeof group.owner.userId === "string" &&
        typeof group.owner.screenName === "string" &&
        Array.isArray(group.lists) &&
        group.lists.every(
          (list: unknown) =>
            isRecord(list) && typeof list.listId === "string" && typeof list.name === "string",
        ),
    )
  );
}
export type MirrorObserver = (
  subject: MembershipSubject,
  emit: (snapshot: MirrorSnapshot) => void,
) => () => void;

/** XList -> the Convex list arg, omitting absent optionals (Convex rejects undefined). */
function listArg(l: XList): Record<string, unknown> {
  return {
    listId: l.id,
    name: l.name,
    ...(l.isPrivate !== undefined ? { isPrivate: l.isPrivate } : {}),
    ...(l.memberCount !== undefined ? { memberCount: l.memberCount } : {}),
  };
}

function recordAssignListArg(l: XList): Record<string, unknown> {
  return {
    listId: l.id,
    name: l.name,
  };
}

function canonicalCatalogKey(lists: readonly XList[]): string {
  const normalized = lists.map(
    (l) => [l.id, l.name, l.isPrivate ?? null, l.memberCount ?? null] as const,
  );
  normalized.sort((a, b) => (a[0] < b[0] ? -1 : Number(a[0] > b[0])));
  return JSON.stringify(normalized);
}

function canonicalListIdsKey(listIds: readonly string[]): string {
  const sorted = [...listIds];
  sorted.sort();
  return JSON.stringify(sorted);
}

function ownerByListMap(catalog: readonly OwnerCatalog[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const group of catalog) {
    for (const list of group.lists) {
      map.set(list.id, group.owner.userId);
    }
  }
  return map;
}

function hasMissingList(
  wireHits: readonly WireMembershipHit[],
  catalog: readonly OwnerCatalog[],
): boolean {
  const known = ownerByListMap(catalog);
  for (const item of wireHits) {
    if ("listIds" in item) {
      for (const listId of item.listIds) {
        if (!known.has(listId)) return true;
      }
    } else if (item.ownerUserId === undefined && !known.has(item.listId)) {
      return true;
    }
  }
  return false;
}

export function decodeMembershipHits(
  wireHits: readonly WireMembershipHit[],
  catalog: readonly OwnerCatalog[],
): MembershipHit[] {
  const ownerByListId = ownerByListMap(catalog);
  const hits: MembershipHit[] = [];
  for (const item of wireHits) {
    if ("listIds" in item) {
      for (const listId of item.listIds) {
        const ownerUserId = ownerByListId.get(listId);
        if (ownerUserId === undefined) continue;
        hits.push({
          listId,
          ownerUserId,
          present: item.present,
          lastSeenAt: item.lastSeenAt,
        });
      }
      continue;
    }
    const ownerUserId = item.ownerUserId ?? ownerByListId.get(item.listId);
    if (ownerUserId === undefined) continue;
    hits.push({
      listId: item.listId,
      ownerUserId,
      present: item.present,
      lastSeenAt: item.lastSeenAt,
    });
  }
  return hits;
}

/**
 * The real Mirror: maps the {@link MembershipStore} seam onto `api.membership.*`
 * over a Convex client, stamping the device key on every call. Private reads
 * exist only for the non-reactive observe fallback (ADR-0009).
 */
export class ConvexMembershipStore implements MembershipStore {
  private readonly lastCatalogByOwner = new Map<
    string,
    { screenName: string; listsKey: string; observedAt: number }
  >();
  private readonly catalogWriteEpoch = new Map<string, number>();
  private readonly lastReconcileByKey = new Map<
    string,
    { ownerScreenName: string; screenName: string; listIdsKey: string; observedAt: number }
  >();
  private readonly reconcileWriteEpoch = new Map<string, number>();
  private readonly ownerReconcileEpoch = new Map<string, number>();
  private catalogCache: { value: OwnerCatalog[]; expiresAt: number } | null = null;
  private catalogInFlight: {
    promise: Promise<OwnerCatalog[]>;
    epoch: number;
    waiters: number;
  } | null = null;
  private catalogReadEpoch = 0;
  private readonly inFlightMemberships = new Map<
    MembershipPerson["identity"],
    Promise<WireMembershipHit[]>
  >();

  constructor(
    private readonly client: ConvexCalls,
    private readonly api: MembershipApiRefs,
    private readonly deviceKey: string,
    private readonly observer?: MirrorObserver,
  ) {}

  private invalidateCatalogRead(): void {
    this.catalogReadEpoch += 1;
    this.catalogCache = null;
    this.catalogInFlight = null;
  }

  private invalidateOwnerReconciles(ownerUserId: string): void {
    this.ownerReconcileEpoch.set(ownerUserId, (this.ownerReconcileEpoch.get(ownerUserId) ?? 0) + 1);
    const prefix = `${ownerUserId}\0`;
    for (const key of this.lastReconcileByKey.keys()) {
      if (key.startsWith(prefix)) this.lastReconcileByKey.delete(key);
    }
  }

  private shouldInvalidateCatalogOnReconcile(owner: Owner): boolean {
    if (this.catalogInFlight !== null) return true;
    if (this.catalogCache === null) return false;
    const found = this.catalogCache.value.find((group) => group.owner.userId === owner.userId);
    if (!found) return true;
    return owner.screenName !== "" && found.owner.screenName !== owner.screenName;
  }

  async recordAssign(
    owner: Owner,
    list: XList,
    observation: ObservedMembershipChanges,
  ): Promise<void> {
    this.catalogWriteEpoch.set(owner.userId, (this.catalogWriteEpoch.get(owner.userId) ?? 0) + 1);
    this.lastCatalogByOwner.delete(owner.userId);
    this.invalidateOwnerReconciles(owner.userId);
    this.invalidateCatalogRead();
    this.inFlightMemberships.clear();

    const results = observation.changes.map((c) => {
      const omitIdentity = c.userId !== undefined && c.identity === `user:${c.userId}`;
      return {
        memberScreenName: c.screenName,
        ...(c.userId !== undefined ? { memberUserId: c.userId } : {}),
        ...(omitIdentity
          ? {}
          : c.identity === null
            ? c.userId !== undefined
              ? { memberIdentity: "" }
              : {}
            : { memberIdentity: c.identity }),
        action: c.action,
        outcome: c.outcome,
        evidence: c.evidence,
        observedAt: c.observedAt,
      };
    });
    for (let start = 0; start < Math.max(results.length, 1); start += RECORD_ASSIGN_BATCH_SIZE) {
      await this.client.mutation(this.api.recordAssign, {
        deviceKey: this.deviceKey,
        owner,
        ownerObservedAt: observation.ownerObservedAt,
        list: recordAssignListArg(list),
        results: results.slice(start, start + RECORD_ASSIGN_BATCH_SIZE),
      });
    }
  }

  async reconcileAuthor(
    owner: Owner,
    person: MembershipPerson,
    snapshot: ObservedMembershipSnapshot,
  ): Promise<void> {
    const key = `${owner.userId}\0${person.identity}`;
    const listIdsKey = canonicalListIdsKey(snapshot.listIds);
    const prev = this.lastReconcileByKey.get(key);
    if (
      prev &&
      prev.ownerScreenName === owner.screenName &&
      prev.screenName === person.screenName &&
      prev.listIdsKey === listIdsKey &&
      snapshot.observedAt >= prev.observedAt
    ) {
      return;
    }

    const stale = prev !== undefined && snapshot.observedAt < prev.observedAt;
    const epoch = (this.reconcileWriteEpoch.get(key) ?? 0) + 1;
    this.reconcileWriteEpoch.set(key, epoch);
    const ownerEpoch = this.ownerReconcileEpoch.get(owner.userId) ?? 0;
    if (!stale) this.lastReconcileByKey.delete(key);
    if (this.shouldInvalidateCatalogOnReconcile(owner)) this.invalidateCatalogRead();
    this.inFlightMemberships.delete(person.identity);

    await this.client.mutation(this.api.reconcileAuthor, {
      deviceKey: this.deviceKey,
      owner,
      screenName: person.screenName,
      memberIdentity: person.identity,
      listIds: snapshot.listIds,
      observedAt: snapshot.observedAt,
      ...(snapshot.ownerObservedAt !== snapshot.observedAt
        ? { ownerObservedAt: snapshot.ownerObservedAt }
        : {}),
    });

    if (
      !stale &&
      this.reconcileWriteEpoch.get(key) === epoch &&
      (this.ownerReconcileEpoch.get(owner.userId) ?? 0) === ownerEpoch
    ) {
      this.lastReconcileByKey.set(key, {
        ownerScreenName: owner.screenName,
        screenName: person.screenName,
        listIdsKey,
        observedAt: snapshot.observedAt,
      });
    }
  }

  async replaceCatalog(owner: Owner, snapshot: CompleteCatalogSnapshot): Promise<void> {
    const listsKey = canonicalCatalogKey(snapshot.lists);
    const prev = this.lastCatalogByOwner.get(owner.userId);
    if (
      prev &&
      prev.screenName === owner.screenName &&
      prev.listsKey === listsKey &&
      snapshot.observedAt >= prev.observedAt
    ) {
      return;
    }

    const stale = prev !== undefined && snapshot.observedAt < prev.observedAt;
    const epoch = (this.catalogWriteEpoch.get(owner.userId) ?? 0) + 1;
    this.catalogWriteEpoch.set(owner.userId, epoch);
    if (!stale) this.lastCatalogByOwner.delete(owner.userId);
    this.invalidateOwnerReconciles(owner.userId);
    this.invalidateCatalogRead();
    this.inFlightMemberships.clear();

    await this.client.mutation(this.api.replaceCatalog, {
      deviceKey: this.deviceKey,
      owner,
      observedAt: snapshot.observedAt,
      ...(snapshot.ownerObservedAt !== snapshot.observedAt
        ? { ownerObservedAt: snapshot.ownerObservedAt }
        : {}),
      lists: snapshot.lists.map(listArg),
    });

    if (!stale && this.catalogWriteEpoch.get(owner.userId) === epoch) {
      this.lastCatalogByOwner.set(owner.userId, {
        screenName: owner.screenName,
        listsKey,
        observedAt: snapshot.observedAt,
      });
    }
  }

  private readMemberships(identity: MembershipPerson["identity"]): Promise<WireMembershipHit[]> {
    // Cast is proven safe by ASSERT_LISTS_CONTAINING in convex-client.ts, which
    const existing = this.inFlightMemberships.get(identity);
    if (existing) return existing;
    const promise = this.client
      .query(this.api.listsContaining, {
        deviceKey: this.deviceKey,
        memberIdentity: identity,
      })
      .then((hits) => {
        if (!isWireMembershipHits(hits)) {
          throw new TypeError("Mirror returned malformed memberships.");
        }
        return hits;
      })
      .finally(() => {
        if (this.inFlightMemberships.get(identity) === promise) {
          this.inFlightMemberships.delete(identity);
        }
      });
    this.inFlightMemberships.set(identity, promise);
    return promise;
  }

  private acquireCatalog(): {
    promise: Promise<{ catalog: OwnerCatalog[]; fromCache: boolean }>;
    release: () => void;
  } {
    const cached = this.catalogCache;
    if (cached !== null && Date.now() < cached.expiresAt) {
      return {
        promise: Promise.resolve({ catalog: cached.value, fromCache: true }),
        release: () => {},
      };
    }
    this.catalogCache = null;
    let entry = this.catalogInFlight;
    if (!entry) {
      const epoch = this.catalogReadEpoch;
      const created: {
        promise: Promise<OwnerCatalog[]>;
        epoch: number;
        waiters: number;
      } = {
        epoch,
        waiters: 0,
        promise: this.client
          .query(this.api.catalog, {
            deviceKey: this.deviceKey,
          })
          .then((groups) => {
            if (!isCatalogGroups(groups)) {
              throw new TypeError("Mirror returned a malformed catalog.");
            }
            const catalog = catalogGroups(groups);
            if (this.catalogInFlight === created) this.catalogInFlight = null;
            if (this.catalogReadEpoch === epoch && created.waiters > 0) {
              this.catalogCache = {
                value: catalog,
                expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
              };
            }
            return catalog;
          })
          .catch((error: unknown) => {
            if (this.catalogInFlight === created) this.catalogInFlight = null;
            throw error;
          }),
      };
      this.catalogInFlight = created;
      entry = created;
    }
    entry.waiters += 1;
    let released = false;
    const tracked = entry;
    return {
      promise: tracked.promise.then((catalog) => ({ catalog, fromCache: false })),
      release: () => {
        if (released) return;
        released = true;
        tracked.waiters = Math.max(0, tracked.waiters - 1);
      },
    };
  }

  observe(subject: MembershipSubject, emit: (snapshot: MirrorSnapshot) => void): () => void {
    if (this.observer) return this.observer(subject, emit);
    let active = true;
    let catalogTask = this.acquireCatalog();
    void Promise.all([
      catalogTask.promise,
      subject.kind === "single"
        ? this.readMemberships(subject.identity)
        : Promise.resolve<WireMembershipHit[]>([]),
    ])
      .then(async ([catalogResult, rawHits]) => {
        catalogTask.release();
        if (!active) return;
        let resolvedCatalog = catalogResult.catalog;
        if (
          catalogResult.fromCache &&
          subject.kind === "single" &&
          hasMissingList(rawHits, resolvedCatalog)
        ) {
          this.invalidateCatalogRead();
          catalogTask = this.acquireCatalog();
          const refreshed = await catalogTask.promise;
          catalogTask.release();
          if (!active) return;
          resolvedCatalog = refreshed.catalog;
        }
        const memberships =
          subject.kind === "single" ? decodeMembershipHits(rawHits, resolvedCatalog) : [];
        emit({ catalog: resolvedCatalog, memberships });
      })
      .catch(() => {
        catalogTask.release();
      });
    return () => {
      active = false;
      catalogTask.release();
    };
  }
}

export function catalogGroups(groups: CatalogGroup[]): OwnerCatalog[] {
  return groups.map((g) => {
    const times = g.lists
      .map((l) => l.lastReconciledAt)
      .filter((t): t is number => t !== undefined);
    const lists: XList[] = g.lists.map((l) => ({
      id: l.listId,
      name: l.name,
      ...(l.isPrivate !== undefined ? { isPrivate: l.isPrivate } : {}),
      ...(l.memberCount !== undefined ? { memberCount: l.memberCount } : {}),
    }));
    return {
      owner: g.owner,
      lists,
      ...(g.lastReconciledAt !== undefined
        ? { lastReconciledAt: g.lastReconciledAt }
        : times.length > 0
          ? { lastReconciledAt: Math.max(...times) }
          : {}),
    };
  });
}
