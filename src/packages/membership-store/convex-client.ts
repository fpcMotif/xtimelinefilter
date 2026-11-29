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
  type MirrorObserver,
} from "./convex";
import type { MembershipStore } from "./types";
import type { MembershipHit } from "./types";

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
  MembershipHit[]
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
  let shared: ConvexClient | null = null;
  let observers = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const acquire = (): ConvexClient => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    shared ??= new ConvexClient(cfg.url);
    observers += 1;
    return shared;
  };
  const release = (): void => {
    observers -= 1;
    if (observers > 0) return;
    idleTimer = setTimeout(() => {
      const idle = shared;
      shared = null;
      idleTimer = undefined;
      void idle?.close();
    }, IDLE_CLOSE_MS);
  };
  const observe: MirrorObserver = (subject, emit) => {
    const client = acquire();
    let catalog: ReturnType<typeof catalogGroups> = [];
    let memberships: MembershipHit[] = [];
    let active = true;
    const publish = (): void => {
      if (active) emit({ catalog, memberships });
    };
    let stopCatalog: () => void = () => {};
    let stopMemberships: () => void = () => {};
    try {
      stopCatalog = client.onUpdate(
        api.membership.catalog,
        { deviceKey: cfg.deviceKey },
        (groups) => {
          catalog = catalogGroups(groups);
          publish();
        },
        () => {},
      );
      if (subject.kind === "single") {
        stopMemberships = client.onUpdate(
          api.membership.listsContaining,
          { deviceKey: cfg.deviceKey, memberIdentity: subject.identity },
          (hits) => {
            memberships = hits;
            publish();
          },
          () => {},
        );
      }
    } catch (error) {
      stopCatalog();
      release();
      throw error;
    }
    return () => {
      if (!active) return;
      active = false;
      stopCatalog();
      stopMemberships();
      release();
    };
  };
  return new ConvexMembershipStore(calls, api.membership, cfg.deviceKey, observe);
}

/** Verifies URL, transport, deployment, and device key with one read-only query. */
export async function testConvexConnection(cfg: { url: string; deviceKey: string }): Promise<void> {
  const client = new ConvexHttpClient(cfg.url);
  await client.query(api.membership.catalog, { deviceKey: cfg.deviceKey });
}
