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

function isMembershipHits(value: unknown): value is MembershipHit[] {
  return (
    Array.isArray(value) &&
    value.every(
      (hit: unknown) =>
        isRecord(hit) &&
        typeof hit.listId === "string" &&
        typeof hit.ownerUserId === "string" &&
        typeof hit.present === "boolean" &&
        typeof hit.lastSeenAt === "number",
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

/**
 * The real Mirror: maps the {@link MembershipStore} seam onto `api.membership.*`
 * over a Convex client, stamping the device key on every call. Private reads
 * exist only for the non-reactive observe fallback (ADR-0009).
 */
export class ConvexMembershipStore implements MembershipStore {
  constructor(
    private readonly client: ConvexCalls,
    private readonly api: MembershipApiRefs,
    private readonly deviceKey: string,
    private readonly observer?: MirrorObserver,
  ) {}

  async recordAssign(
    owner: Owner,
    list: XList,
    observation: ObservedMembershipChanges,
  ): Promise<void> {
    const results = observation.changes.map((c) => ({
      memberScreenName: c.screenName,
      ...(c.userId !== undefined ? { memberUserId: c.userId } : {}),
      ...(c.identity !== null ? { memberIdentity: c.identity } : {}),
      action: c.action,
      outcome: c.outcome,
      evidence: c.evidence,
      observedAt: c.observedAt,
    }));
    for (let start = 0; start < Math.max(results.length, 1); start += RECORD_ASSIGN_BATCH_SIZE) {
      await this.client.mutation(this.api.recordAssign, {
        deviceKey: this.deviceKey,
        owner,
        ownerObservedAt: observation.ownerObservedAt,
        list: listArg(list),
        results: results.slice(start, start + RECORD_ASSIGN_BATCH_SIZE),
      });
    }
  }

  async reconcileAuthor(
    owner: Owner,
    person: MembershipPerson,
    snapshot: ObservedMembershipSnapshot,
  ): Promise<void> {
    await this.client.mutation(this.api.reconcileAuthor, {
      deviceKey: this.deviceKey,
      owner,
      screenName: person.screenName,
      memberIdentity: person.identity,
      listIds: snapshot.listIds,
      observedAt: snapshot.observedAt,
      ownerObservedAt: snapshot.ownerObservedAt,
    });
  }

  async replaceCatalog(owner: Owner, snapshot: CompleteCatalogSnapshot): Promise<void> {
    await this.client.mutation(this.api.replaceCatalog, {
      deviceKey: this.deviceKey,
      owner,
      observedAt: snapshot.observedAt,
      ownerObservedAt: snapshot.ownerObservedAt,
      lists: snapshot.lists.map(listArg),
    });
  }

  private async readMemberships(identity: MembershipPerson["identity"]): Promise<MembershipHit[]> {
    // Cast is proven safe by ASSERT_LISTS_CONTAINING in convex-client.ts, which
    // checks the backend's generated return type against MembershipHit[].
    const hits = await this.client.query(this.api.listsContaining, {
      deviceKey: this.deviceKey,
      memberIdentity: identity,
    });
    if (!isMembershipHits(hits)) throw new TypeError("Mirror returned malformed memberships.");
    return hits;
  }

  private async readCatalog(): Promise<OwnerCatalog[]> {
    const groups = await this.client.query(this.api.catalog, {
      deviceKey: this.deviceKey,
    });
    if (!isCatalogGroups(groups)) throw new TypeError("Mirror returned a malformed catalog.");
    return catalogGroups(groups);
  }

  observe(subject: MembershipSubject, emit: (snapshot: MirrorSnapshot) => void): () => void {
    if (this.observer) return this.observer(subject, emit);
    let active = true;
    void Promise.all([
      this.readCatalog(),
      subject.kind === "single"
        ? this.readMemberships(subject.identity)
        : Promise.resolve<MembershipHit[]>([]),
    ])
      .then(([catalog, memberships]) => {
        if (active) emit({ catalog, memberships });
      })
      .catch(() => {});
    return () => {
      active = false;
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
