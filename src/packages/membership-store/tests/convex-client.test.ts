import { afterEach, describe, expect, it, vi } from "bun:test";

// Stub the only true external boundary: the Convex HTTP client. Shared spies are
// hoisted so the (hoisted) vi.mock factory can close over them, letting us assert
// buildConvexMembershipStore wires its two arrow delegates onto the http client.
const h = vi.hoisted(() => ({
  mutation: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  query: vi.fn(async (..._args: unknown[]): Promise<unknown> => []),
  ctorUrls: new Array<string>(),
  subscriptions: new Array<{
    args: Record<string, unknown>;
    callback: (value: never) => void;
    onError: () => void;
    stop: ReturnType<typeof vi.fn>;
  }>(),
  closes: 0,
  clientConstructions: 0,
}));

vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    mutation = h.mutation;
    query = h.query;
    constructor(url: string) {
      h.ctorUrls.push(url);
    }
  },
  ConvexClient: class {
    constructor(url: string) {
      h.ctorUrls.push(url);
      h.clientConstructions++;
    }
    onUpdate(
      _ref: unknown,
      args: Record<string, unknown>,
      callback: (value: never) => void,
      onError: () => void,
    ) {
      const stop = vi.fn();
      h.subscriptions.push({ args, callback, onError, stop });
      return stop;
    }
    async close() {
      h.closes++;
    }
  },
}));

import { present } from "@/core/narrow";
import {
  buildConvexMembershipStore,
  testConvexConnection,
} from "@/packages/membership-store/convex-client";

import { api } from "../../../../convex/_generated/api";

function deliver(subscription: { callback: (value: never) => void }, value: unknown): void {
  Reflect.apply(subscription.callback, undefined, [value]);
}

describe("buildConvexMembershipStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("constructs a ConvexHttpClient at the configured url", () => {
    buildConvexMembershipStore({ url: "https://silent-crab-355.convex.cloud", deviceKey: "dk" });
    expect(h.ctorUrls).toContain("https://silent-crab-355.convex.cloud");
  });

  it("delegates a mutation method onto the http client", async () => {
    h.mutation.mockClear();
    const store = buildConvexMembershipStore({ url: "https://x.convex.cloud", deviceKey: "dk" });
    await store.reconcileAuthor(
      { userId: "9", screenName: "me" },
      { screenName: "alice", identity: "user:10" },
      { listIds: ["L1"], observedAt: 123, ownerObservedAt: 122 },
    );
    expect(h.mutation).toHaveBeenCalledTimes(1);
    expect(h.mutation.mock.calls[0]).toEqual([
      api.membership.reconcileAuthor,
      {
        deviceKey: "dk",
        owner: { userId: "9", screenName: "me" },
        screenName: "alice",
        memberIdentity: "user:10",
        listIds: ["L1"],
        observedAt: 123,
        ownerObservedAt: 122,
      },
    ]);
  });

  it("keeps the HTTP query delegate available to the store seam", async () => {
    h.query.mockClear();
    const store = buildConvexMembershipStore({ url: "https://x.convex.cloud", deviceKey: "dk" });
    const inner: unknown = Reflect.get(store, "client");
    if (typeof inner !== "object" || inner === null) throw new Error("store has no client");
    const query: unknown = Reflect.get(inner, "query");
    if (typeof query !== "function") throw new Error("client has no query");

    await Reflect.apply(query, inner, ["catalog", { deviceKey: "dk" }]);

    expect(h.query).toHaveBeenCalledWith("catalog", { deviceKey: "dk" });
  });

  it("tests a connection with one read-only catalog query", async () => {
    h.query.mockClear();
    h.subscriptions.length = 0;
    h.query.mockResolvedValueOnce([]);
    await testConvexConnection({ url: "https://x.convex.cloud", deviceKey: "dk" });
    expect(h.query).toHaveBeenCalledOnce();
    expect(present(h.query.mock.calls[0])[1]).toEqual({ deviceKey: "dk" });
    expect(h.subscriptions).toHaveLength(0);
  });

  it("uses reactive queries for observe and closes them on dispose", () => {
    h.subscriptions.length = 0;
    h.closes = 0;
    vi.useFakeTimers();
    const store = buildConvexMembershipStore({ url: "https://x.convex.cloud", deviceKey: "dk" });
    const emit = vi.fn();
    const stop = store.observe({ kind: "single", identity: "user:10" }, emit);
    expect(h.subscriptions.map((subscription) => subscription.args)).toEqual([
      { deviceKey: "dk" },
      { deviceKey: "dk", memberIdentity: "user:10" },
    ]);

    deliver(present(h.subscriptions[0]), [
      { owner: { userId: "1", screenName: "me" }, lists: [{ listId: "L1", name: "One" }] },
    ]);
    deliver(present(h.subscriptions[1]), [
      { ownerUserId: "1", listId: "L1", present: true, lastSeenAt: 1 },
    ]);
    expect(emit).toHaveBeenLastCalledWith({
      catalog: [{ owner: { userId: "1", screenName: "me" }, lists: [{ id: "L1", name: "One" }] }],
      memberships: [{ ownerUserId: "1", listId: "L1", present: true, lastSeenAt: 1 }],
    });

    stop();
    stop();
    deliver(present(h.subscriptions[0]), []);
    present(h.subscriptions[0]).onError();
    present(h.subscriptions[1]).onError();
    expect(present(h.subscriptions[1]).stop).toHaveBeenCalledTimes(1);
    expect(h.closes).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(present(h.subscriptions[0]).stop).toHaveBeenCalledTimes(1);
    expect(h.closes).toBe(1);
  });

  it("shares one client between two observers", () => {
    vi.useFakeTimers();
    h.clientConstructions = 0;
    const store = buildConvexMembershipStore({ url: "https://x.convex.cloud", deviceKey: "dk" });
    const stopA = store.observe({ kind: "bulk" }, vi.fn());
    const stopB = store.observe({ kind: "bulk" }, vi.fn());
    expect(h.clientConstructions).toBe(1);
    stopA();
    stopB();
    vi.advanceTimersByTime(60_000);
  });

  it("keeps the client through a quick reopen", () => {
    vi.useFakeTimers();
    h.clientConstructions = 0;
    h.closes = 0;
    const store = buildConvexMembershipStore({ url: "https://x.convex.cloud", deviceKey: "dk" });
    store.observe({ kind: "bulk" }, vi.fn())();
    vi.advanceTimersByTime(10_000);
    const stop = store.observe({ kind: "bulk" }, vi.fn());
    expect(h.clientConstructions).toBe(1);
    expect(h.closes).toBe(0);
    stop();
    vi.advanceTimersByTime(60_000);
  });

  it("closes the client after the idle period", () => {
    vi.useFakeTimers();
    h.clientConstructions = 0;
    h.closes = 0;
    const store = buildConvexMembershipStore({ url: "https://x.convex.cloud", deviceKey: "dk" });
    store.observe({ kind: "bulk" }, vi.fn())();
    vi.advanceTimersByTime(60_000);
    expect(h.closes).toBe(1);
    const stop = store.observe({ kind: "bulk" }, vi.fn());
    expect(h.clientConstructions).toBe(2);
    stop();
    vi.advanceTimersByTime(60_000);
  });

  it("observes only the catalog for a bulk subject", async () => {
    vi.useFakeTimers();
    h.subscriptions.length = 0;
    const store = buildConvexMembershipStore({ url: "https://x.convex.cloud", deviceKey: "dk" });
    const emit = vi.fn();
    const stop = store.observe({ kind: "bulk" }, emit);
    expect(h.subscriptions).toHaveLength(1);
    deliver(present(h.subscriptions[0]), []);
    expect(emit).toHaveBeenCalledWith({ catalog: [], memberships: [] });
    const stopSecond = store.observe({ kind: "bulk" }, vi.fn());
    stopSecond();
    await Promise.resolve();
    stop();
    vi.advanceTimersByTime(60_000);
  });

  it("shares one ConvexClient, catalog subscription, and identity subscription across active observers", async () => {
    vi.useFakeTimers();
    h.subscriptions.length = 0;
    h.closes = 0;
    const prevCtors = h.ctorUrls.length;
    const storeA = buildConvexMembershipStore({
      url: "https://shared.convex.cloud",
      deviceKey: "dk",
    });
    const storeB = buildConvexMembershipStore({
      url: "https://shared.convex.cloud",
      deviceKey: "dk",
    });
    const emitA = vi.fn();
    const emitB = vi.fn();
    const emitC = vi.fn();
    const emitD = vi.fn();
    const emitE = vi.fn();

    const stopA = storeA.observe({ kind: "single", identity: "user:10" }, emitA);
    const stopB = storeB.observe({ kind: "single", identity: "user:10" }, emitB);
    expect(h.ctorUrls.slice(prevCtors)).toEqual([
      "https://shared.convex.cloud",
      "https://shared.convex.cloud",
      "https://shared.convex.cloud",
    ]);
    expect(h.subscriptions).toHaveLength(2);

    deliver(present(h.subscriptions[1]), [{ listIds: ["L1"], present: true, lastSeenAt: 5 }]);
    const stopEarly = storeB.observe({ kind: "single", identity: "user:10" }, emitC);
    const stopStopped = storeB.observe({ kind: "single", identity: "user:10" }, emitE);
    stopStopped();
    await Promise.resolve();
    expect(emitC).toHaveBeenLastCalledWith({ catalog: [], memberships: [] });
    expect(emitE).not.toHaveBeenCalled();

    deliver(present(h.subscriptions[0]), [
      { owner: { userId: "1", screenName: "me" }, lists: [{ listId: "L1", name: "One" }] },
    ]);
    const expected = {
      catalog: [{ owner: { userId: "1", screenName: "me" }, lists: [{ id: "L1", name: "One" }] }],
      memberships: [{ listId: "L1", ownerUserId: "1", present: true, lastSeenAt: 5 }],
    };
    expect(emitA).toHaveBeenLastCalledWith(expected);
    expect(emitB).toHaveBeenLastCalledWith(expected);
    expect(emitC).toHaveBeenLastCalledWith(expected);

    const stopD = storeB.observe({ kind: "single", identity: "user:20" }, emitD);
    expect(h.subscriptions).toHaveLength(3);
    await Promise.resolve();
    expect(emitD).toHaveBeenLastCalledWith({ catalog: expected.catalog, memberships: [] });

    stopA();
    stopEarly();
    expect(h.closes).toBe(0);
    expect(present(h.subscriptions[1]).stop).toHaveBeenCalledTimes(0);

    stopB();
    expect(present(h.subscriptions[1]).stop).toHaveBeenCalledTimes(1);
    expect(h.closes).toBe(0);

    stopD();
    expect(present(h.subscriptions[2]).stop).toHaveBeenCalledTimes(1);
    expect(h.closes).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(present(h.subscriptions[0]).stop).toHaveBeenCalledTimes(1);
    expect(h.closes).toBe(1);
  });
});
