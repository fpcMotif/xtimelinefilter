import { ConvexClient, ConvexHttpClient } from "convex/browser";
import type { FunctionReference, FunctionReturnType, FunctionType } from "convex/server";

// convex/_generated lives outside src/ (own tsconfig); the api refs stay opaque
// to ConvexMembershipStore, so this glue file is the only src/ → convex/ import.
import { api } from "../../../convex/_generated/api";
import {
  catalogGroups,
  type CatalogGroup,
  type ConvexCalls,
  ConvexMembershipStore,
  decodeMembershipHits,
  type MirrorObserver,
  type WireMembershipHit,
} from "./convex";
import type { MembershipPerson, MembershipStore, MirrorSnapshot, OwnerCatalog } from "./types";

/**
 * Compile-time bridge to the generated types, which the seam's runtime guards
 * (convex.ts) check only at run time: if a membership query's backend
 * validator drifts from the shape the store reads, the matching assertion
 * stops resolving to `true` and the build fails — so convex/ stays the single
 * source of truth for these wire types (ADR-0009), with zero runtime cost.
 */
type Assignable<A, B> = A extends B ? true : false;
const ASSERT_LISTS_CONTAINING: Assignable<
  FunctionReturnType<typeof api.membership.listsContaining>,
  WireMembershipHit[]
> = true;
const ASSERT_CATALOG: Assignable<
  FunctionReturnType<typeof api.membership.catalog>,
  CatalogGroup[]
> = true;
void ASSERT_LISTS_CONTAINING;
void ASSERT_CATALOG;

const IDLE_CLOSE_MS = 30_000;

function isFunctionReference<Type extends FunctionType>(
  value: unknown,
): value is FunctionReference<Type> {
  return (
    typeof value === "string" ||
    (typeof value === "object" && value !== null) ||
    typeof value === "function"
  );
}

interface SharedSubscriber {
  active: boolean;
  publish: () => void;
}

interface SharedMembershipSub {
  identity: MembershipPerson["identity"];
  rawHits: WireMembershipHit[];
  hasData: boolean;
  subscribers: Set<SharedSubscriber>;
  stop: () => void;
}

interface SharedConnection {
  client: ConvexClient;
  catalog: OwnerCatalog[];
  hasCatalog: boolean;
  subscribers: Set<SharedSubscriber>;
  membershipSubs: Map<MembershipPerson["identity"], SharedMembershipSub>;
  stopCatalog: () => void;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

const sharedConnections = new Map<string, SharedConnection>();

function acquireSharedConnection(cfg: { url: string; deviceKey: string }): {
  key: string;
  entry: SharedConnection;
} {
  const key = JSON.stringify([cfg.url, cfg.deviceKey]);
  const existing = sharedConnections.get(key);
  if (existing) {
    clearTimeout(existing.idleTimer);
    existing.idleTimer = undefined;
    return { key, entry: existing };
  }

  const client = new ConvexClient(cfg.url);
  const entry: SharedConnection = {
    client,
    catalog: [],
    hasCatalog: false,
    subscribers: new Set(),
    membershipSubs: new Map(),
    stopCatalog: client.onUpdate(
      api.membership.catalog,
      { deviceKey: cfg.deviceKey },
      (groups) => {
        entry.catalog = catalogGroups(groups);
        entry.hasCatalog = true;
        for (const subscriber of entry.subscribers) subscriber.publish();
      },
      () => {},
    ),
    idleTimer: undefined,
  };
  sharedConnections.set(key, entry);
  return { key, entry };
}
/**
 * Builds the real Mirror over a Convex HTTP client. HTTP (not the reactive
 * WebSocket) is deliberate for the record/reconcile path: no persistent
 * connection to be killed with an MV3 service worker, and a plain cross-origin
 * POST that `host_permissions` + Convex's CORS allow. The picker's live "already
 * in" subscription layers a reactive client on top separately (goal 7).
 */
export function buildConvexMembershipStore(cfg: {
  url: string;
  deviceKey: string;
}): MembershipStore {
  const http = new ConvexHttpClient(cfg.url);
  const calls: ConvexCalls = {
    mutation: (ref, args) => {
      if (!isFunctionReference<"mutation">(ref))
        throw new TypeError("Expected a mutation reference.");
      return http.mutation(ref, args);
    },
    query: (ref, args) => {
      if (!isFunctionReference<"query">(ref)) throw new TypeError("Expected a query reference.");
      return http.query(ref, args);
    },
  };
  const observe: MirrorObserver = (subject, emit) => {
    const { key, entry } = acquireSharedConnection(cfg);
    let membershipSub: SharedMembershipSub | undefined;
    const subscriber: SharedSubscriber = {
      active: true,
      publish: () => {
        if (!subscriber.active) return;
        const snapshot: MirrorSnapshot = {
          catalog: entry.catalog,
          memberships: membershipSub
            ? decodeMembershipHits(membershipSub.rawHits, entry.catalog)
            : [],
        };
        emit(snapshot);
      },
    };

    if (subject.kind === "single") {
      const existingSub = entry.membershipSubs.get(subject.identity);
      if (existingSub) {
        membershipSub = existingSub;
        existingSub.subscribers.add(subscriber);
      } else {
        const createdSub: SharedMembershipSub = {
          identity: subject.identity,
          rawHits: [],
          hasData: false,
          subscribers: new Set([subscriber]),
          stop: entry.client.onUpdate(
            api.membership.listsContaining,
            { deviceKey: cfg.deviceKey, memberIdentity: subject.identity },
            (hits) => {
              createdSub.rawHits = hits;
              createdSub.hasData = true;
              for (const sub of createdSub.subscribers) sub.publish();
            },
            () => {},
          ),
        };
        membershipSub = createdSub;
        entry.membershipSubs.set(subject.identity, createdSub);
      }
    }
    entry.subscribers.add(subscriber);

    if (entry.hasCatalog || membershipSub?.hasData) {
      queueMicrotask(() => {
        subscriber.publish();
      });
    }

    return () => {
      if (!subscriber.active) return;
      subscriber.active = false;
      entry.subscribers.delete(subscriber);
      if (membershipSub) {
        membershipSub.subscribers.delete(subscriber);
        if (membershipSub.subscribers.size === 0) {
          entry.membershipSubs.delete(membershipSub.identity);
          membershipSub.stop();
        }
      }
      if (entry.subscribers.size === 0) {
        entry.idleTimer = setTimeout(() => {
          if (entry.subscribers.size > 0) return;
          sharedConnections.delete(key);
          entry.stopCatalog();
          void entry.client.close();
        }, IDLE_CLOSE_MS);
      }
    };
  };
  return new ConvexMembershipStore(calls, api.membership, cfg.deviceKey, observe);
}

/** Verifies URL, transport, deployment, and device key with one read-only query. */
export async function testConvexConnection(cfg: { url: string; deviceKey: string }): Promise<void> {
  const client = new ConvexHttpClient(cfg.url);
  await client.query(api.membership.catalog, { deviceKey: cfg.deviceKey });
}
