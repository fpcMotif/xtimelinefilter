import { afterEach, describe, expect, it, vi } from "bun:test";

import { present } from "@/core/narrow";
import {
  type ConvexCalls,
  ConvexMembershipStore,
  decodeMembershipHits,
  type MembershipApiRefs,
} from "@/packages/membership-store/convex";
import type { Owner } from "@/packages/membership-store/types";
import type { XList } from "@/packages/x-client/types";

const refs: MembershipApiRefs = {
  recordAssign: "ref.recordAssign",
  reconcileAuthor: "ref.reconcileAuthor",
  replaceCatalog: "ref.replaceCatalog",
  listsContaining: "ref.listsContaining",
  catalog: "ref.catalog",
};
const owner: Owner = { userId: "100", screenName: "operator" };
const list: XList = { id: "L1", name: "Builders", isPrivate: true, memberCount: 5 };
const KEY = "dk";

class FakeConvex implements ConvexCalls {
  calls: Array<{ kind: "mutation" | "query"; ref: unknown; args: Record<string, unknown> }> = [];
  queryResults = new Map<unknown, unknown>();
  async mutation(ref: unknown, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ kind: "mutation", ref, args });
    return null;
  }
  async query(ref: unknown, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ kind: "query", ref, args });
    return this.queryResults.get(ref) ?? null;
  }
}

function resultsOf(call: { args: Record<string, unknown> }): unknown[] {
  const results = call.args.results;
  return Array.isArray(results) ? results : [];
}

function make() {
  const fake = new FakeConvex();
  return { fake, store: new ConvexMembershipStore(fake, refs, KEY) };
}

describe("ConvexMembershipStore", () => {
  it("falls back to one-shot catalog observation for bulk subjects", async () => {
    const { fake, store } = make();
    fake.queryResults.set(refs.catalog, []);
    const snapshots: unknown[] = [];
    const stop = store.observe({ kind: "bulk" }, (snapshot) => snapshots.push(snapshot));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toEqual([{ catalog: [], memberships: [] }]);
    stop();
  });

  it("suppresses disposed and failed one-shot observations", async () => {
    const { fake, store } = make();
    let release!: (value: unknown[]) => void;
    fake.queryResults.set(
      refs.catalog,
      new Promise<unknown[]>((resolve) => {
        release = resolve;
      }),
    );
    fake.queryResults.set(refs.listsContaining, []);
    const snapshots: unknown[] = [];
    const stop = store.observe({ kind: "single", identity: "user:alice" }, (snapshot) =>
      snapshots.push(snapshot),
    );
    stop();
    release([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toEqual([]);

    fake.queryResults.set(refs.catalog, Promise.reject(new Error("offline")));
    store.observe({ kind: "bulk" }, (snapshot) => snapshots.push(snapshot));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toEqual([]);
  });

  it("recordAssign maps changes to results (action+outcome), list.id->listId, with deviceKey", async () => {
    const { fake, store } = make();
    await store.recordAssign(owner, list, {
      ownerObservedAt: 122,
      changes: [
        {
          screenName: "alice",
          userId: "9",
          identity: "user:9",
          action: "add",
          outcome: "added",
          evidence: "server-response",
          observedAt: 123,
        },
        {
          screenName: "bob",
          identity: null,
          action: "remove",
          outcome: "removed",
          evidence: "server-response",
          observedAt: 124,
        },
      ],
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toEqual({
      kind: "mutation",
      ref: refs.recordAssign,
      args: {
        deviceKey: KEY,
        owner,
        ownerObservedAt: 122,
        list: { listId: "L1", name: "Builders" },
        results: [
          {
            memberScreenName: "alice",
            memberUserId: "9",
            action: "add",
            outcome: "added",
            evidence: "server-response",
            observedAt: 123,
          },
          {
            memberScreenName: "bob",
            action: "remove",
            outcome: "removed",
            evidence: "server-response",
            observedAt: 124,
          },
        ],
      },
    });
  });

  it("recordAssign preserves explicit non-user identities and marks userId+null identity audit-only", async () => {
    const { fake, store } = make();
    await store.recordAssign(owner, list, {
      ownerObservedAt: 122,
      changes: [
        {
          screenName: "alice",
          userId: "9",
          identity: null,
          action: "add",
          outcome: "added",
          evidence: "server-response",
          observedAt: 123,
        },
        {
          screenName: "carol",
          userId: "10",
          identity: "tweet:55",
          action: "add",
          outcome: "added",
          evidence: "server-response",
          observedAt: 124,
        },
        {
          screenName: "dave",
          identity: "tweet:77",
          action: "remove",
          outcome: "removed",
          evidence: "server-response",
          observedAt: 125,
        },
      ],
    });
    expect(fake.calls[0]?.args.results).toEqual([
      {
        memberScreenName: "alice",
        memberUserId: "9",
        memberIdentity: "",
        action: "add",
        outcome: "added",
        evidence: "server-response",
        observedAt: 123,
      },
      {
        memberScreenName: "carol",
        memberUserId: "10",
        memberIdentity: "tweet:55",
        action: "add",
        outcome: "added",
        evidence: "server-response",
        observedAt: 124,
      },
      {
        memberScreenName: "dave",
        memberIdentity: "tweet:77",
        action: "remove",
        outcome: "removed",
        evidence: "server-response",
        observedAt: 125,
      },
    ]);
  });

  it("batches more than 256 audit observations without dropping or reordering them", async () => {
    const { fake, store } = make();
    await store.recordAssign(owner, list, {
      ownerObservedAt: 0,
      changes: Array.from({ length: 257 }, (_, i) => ({
        screenName: `person-${i}`,
        identity: `user:${i}`,
        action: "add" as const,
        outcome: "added",
        evidence: "server-response" as const,
        observedAt: i,
      })),
    });

    expect(fake.calls).toHaveLength(2);
    expect(fake.calls.map((call) => resultsOf(call).length)).toEqual([256, 1]);
    expect(resultsOf(present(fake.calls[0]))[0]).toMatchObject({
      memberScreenName: "person-0",
    });
    expect(resultsOf(present(fake.calls[1]))[0]).toMatchObject({
      memberScreenName: "person-256",
    });
  });

  it("fallback observation reads memberships with deviceKey+screenName", async () => {
    const { fake, store } = make();
    const hits = [{ listId: "L1", ownerUserId: "100", present: true, lastSeenAt: 7 }];
    fake.queryResults.set(refs.catalog, []);
    fake.queryResults.set(refs.listsContaining, hits);
    const snapshots: unknown[] = [];
    store.observe({ kind: "single", identity: "user:9" }, (snapshot) => snapshots.push(snapshot));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toEqual([{ catalog: [], memberships: hits }]);
    expect(fake.calls).toContainEqual({
      kind: "query",
      ref: refs.listsContaining,
      args: { deviceKey: KEY, memberIdentity: "user:9" },
    });
  });

  it("fallback observation maps listId->id and derives per-Owner lastReconciledAt (max)", async () => {
    const { fake, store } = make();
    fake.queryResults.set(refs.catalog, [
      {
        owner,
        lists: [
          { listId: "L1", name: "A", isPrivate: false, lastReconciledAt: 10 },
          { listId: "L2", name: "B", memberCount: 3, lastReconciledAt: 25 },
        ],
      },
    ]);
    const snapshots: unknown[] = [];
    store.observe({ kind: "bulk" }, (snapshot) => snapshots.push(snapshot));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toEqual([
      {
        catalog: [
          {
            owner,
            lists: [
              { id: "L1", name: "A", isPrivate: false },
              { id: "L2", name: "B", memberCount: 3 },
            ],
            lastReconciledAt: 25,
          },
        ],
        memberships: [],
      },
    ]);
  });

  it("omits lastReconciledAt when fallback catalog rows lack it", async () => {
    const { fake, store } = make();
    fake.queryResults.set(refs.catalog, [
      { owner, lists: [{ listId: "L1", name: "A" }] }, // no lastReconciledAt anywhere
    ]);
    const snapshots: unknown[] = [];
    store.observe({ kind: "bulk" }, (snapshot) => snapshots.push(snapshot));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toEqual([
      { catalog: [{ owner, lists: [{ id: "L1", name: "A" }] }], memberships: [] },
    ]);
  });

  it("keeps Owner freshness when a complete catalog is empty", async () => {
    const { fake, store } = make();
    fake.queryResults.set(refs.catalog, [{ owner, lists: [], lastReconciledAt: 123 }]);
    const snapshots: unknown[] = [];
    store.observe({ kind: "bulk" }, (snapshot) => snapshots.push(snapshot));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toEqual([
      {
        catalog: [{ owner, lists: [], lastReconciledAt: 123 }],
        memberships: [],
      },
    ]);
  });

  it("replaceCatalog maps each XList.id->listId, observedAt, and omits absent optionals", async () => {
    const { fake, store } = make();
    await store.replaceCatalog(owner, {
      lists: [list, { id: "L2", name: "Friends" }],
      observedAt: 123,
      ownerObservedAt: 122,
    });
    expect(fake.calls[0]).toEqual({
      kind: "mutation",
      ref: refs.replaceCatalog,
      args: {
        deviceKey: KEY,
        owner,
        observedAt: 123,
        ownerObservedAt: 122,
        lists: [
          { listId: "L1", name: "Builders", isPrivate: true, memberCount: 5 },
          { listId: "L2", name: "Friends" },
        ],
      },
    });
  });

  it("reconcileAuthor passes owner, screenName, listIds with deviceKey", async () => {
    const { fake, store } = make();
    await store.reconcileAuthor(
      owner,
      { screenName: "alice", identity: "user:9" },
      { listIds: ["L1", "L2"], observedAt: 123, ownerObservedAt: 122 },
    );
    expect(fake.calls[0]).toEqual({
      kind: "mutation",
      ref: refs.reconcileAuthor,
      args: {
        deviceKey: KEY,
        owner,
        screenName: "alice",
        memberIdentity: "user:9",
        listIds: ["L1", "L2"],
        observedAt: 123,
        ownerObservedAt: 122,
      },
    });
  });

  describe("write deduplication and read caching", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("deduplicates identical replaceCatalog calls and invalidates on change, error, or recordAssign", async () => {
      const { fake, store } = make();
      const l1: XList = { id: "L1", name: "Builders", isPrivate: true, memberCount: 5 };
      const l2: XList = { id: "L2", name: "Friends" };

      await store.replaceCatalog(owner, {
        lists: [l2, l1],
        observedAt: 100,
        ownerObservedAt: 100,
      });
      await store.replaceCatalog(owner, {
        lists: [l1, l2],
        observedAt: 200,
        ownerObservedAt: 200,
      });
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.args.ownerObservedAt).toBeUndefined();

      await store.replaceCatalog(owner, {
        lists: [l1, { id: "L2", name: "Friends Renamed" }],
        observedAt: 50,
        ownerObservedAt: 50,
      });
      expect(fake.calls).toHaveLength(2);

      await store.replaceCatalog(owner, {
        lists: [l1, l2],
        observedAt: 250,
        ownerObservedAt: 250,
      });
      expect(fake.calls).toHaveLength(2);

      await store.recordAssign(owner, l1, { ownerObservedAt: 300, changes: [] });
      await store.replaceCatalog(owner, {
        lists: [l1, l2],
        observedAt: 350,
        ownerObservedAt: 350,
      });
      expect(fake.calls).toHaveLength(4);

      const failNext = vi.spyOn(fake, "mutation").mockRejectedValueOnce(new Error("boom"));
      await expect(
        store.replaceCatalog(owner, {
          lists: [l1],
          observedAt: 400,
          ownerObservedAt: 400,
        }),
      ).rejects.toThrow("boom");
      failNext.mockRestore();

      await store.replaceCatalog(owner, {
        lists: [l1, l2],
        observedAt: 450,
        ownerObservedAt: 450,
      });
      expect(fake.calls).toHaveLength(5);
    });

    it("avoids poisoning replaceCatalog cache when an overlapping write finishes late", async () => {
      let releaseFirst!: () => void;
      const calls: ConvexCalls = {
        mutation: (_ref, args) => {
          if (args.observedAt === 100) {
            return new Promise((resolve) => {
              releaseFirst = () => resolve(null);
            });
          }
          return Promise.resolve(null);
        },
        query: async () => null,
      };
      const spy = vi.spyOn(calls, "mutation");
      const store = new ConvexMembershipStore(calls, refs, KEY);

      const first = store.replaceCatalog(owner, {
        lists: [{ id: "L1", name: "One" }],
        observedAt: 100,
        ownerObservedAt: 100,
      });
      await store.replaceCatalog(owner, {
        lists: [{ id: "L2", name: "Two" }],
        observedAt: 200,
        ownerObservedAt: 200,
      });
      releaseFirst();
      await first;

      await store.replaceCatalog(owner, {
        lists: [{ id: "L1", name: "One" }],
        observedAt: 300,
        ownerObservedAt: 300,
      });
      expect(spy).toHaveBeenCalledTimes(3);
    });

    it("deduplicates identical reconcileAuthor calls and invalidates on writes or stale timestamps", async () => {
      const { fake, store } = make();
      const person = { screenName: "alice", identity: "user:9" as const };
      const otherOwner: Owner = { userId: "200", screenName: "other" };

      await store.reconcileAuthor(otherOwner, person, {
        listIds: ["L9"],
        observedAt: 100,
        ownerObservedAt: 100,
      });
      await store.reconcileAuthor(owner, person, {
        listIds: ["L2", "L1"],
        observedAt: 100,
        ownerObservedAt: 100,
      });
      await store.reconcileAuthor(owner, person, {
        listIds: ["L1", "L2"],
        observedAt: 150,
        ownerObservedAt: 150,
      });
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1]?.args.ownerObservedAt).toBeUndefined();

      await store.reconcileAuthor(owner, person, {
        listIds: ["L1"],
        observedAt: 50,
        ownerObservedAt: 50,
      });
      expect(fake.calls).toHaveLength(3);

      await store.reconcileAuthor(owner, person, {
        listIds: ["L1", "L2"],
        observedAt: 200,
        ownerObservedAt: 200,
      });
      expect(fake.calls).toHaveLength(3);

      await store.replaceCatalog(owner, {
        lists: [{ id: "L1", name: "Builders" }],
        observedAt: 250,
        ownerObservedAt: 250,
      });
      await store.reconcileAuthor(otherOwner, person, {
        listIds: ["L9"],
        observedAt: 300,
        ownerObservedAt: 300,
      });
      await store.reconcileAuthor(owner, person, {
        listIds: ["L1", "L2"],
        observedAt: 300,
        ownerObservedAt: 300,
      });
      expect(fake.calls).toHaveLength(5);
    });

    it("avoids poisoning reconcileAuthor cache when an overlapping write finishes late", async () => {
      let releaseFirst!: () => void;
      const calls: ConvexCalls = {
        mutation: (_ref, args) => {
          if (args.observedAt === 100) {
            return new Promise((resolve) => {
              releaseFirst = () => resolve(null);
            });
          }
          return Promise.resolve(null);
        },
        query: async () => null,
      };
      const spy = vi.spyOn(calls, "mutation");
      const store = new ConvexMembershipStore(calls, refs, KEY);
      const person = { screenName: "alice", identity: "user:9" as const };

      const first = store.reconcileAuthor(owner, person, {
        listIds: ["L1"],
        observedAt: 100,
        ownerObservedAt: 100,
      });
      await store.replaceCatalog(owner, {
        lists: [{ id: "L1", name: "One" }],
        observedAt: 200,
        ownerObservedAt: 200,
      });
      releaseFirst();
      await first;

      await store.reconcileAuthor(owner, person, {
        listIds: ["L1"],
        observedAt: 300,
        ownerObservedAt: 300,
      });
      expect(spy).toHaveBeenCalledTimes(3);
    });

    it("caches catalog reads with TTL, coalesces concurrent reads, and handles invalidation", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      const { fake, store } = make();
      fake.queryResults.set(refs.catalog, [{ owner, lists: [{ listId: "L1", name: "Builders" }] }]);
      fake.queryResults.set(refs.listsContaining, [
        { present: true, lastSeenAt: 10, listIds: ["L1"] },
      ]);

      const snapshots: unknown[] = [];
      const stop1 = store.observe({ kind: "single", identity: "user:9" }, (s) => snapshots.push(s));
      const stop2 = store.observe({ kind: "single", identity: "user:9" }, (s) => snapshots.push(s));
      await vi.advanceTimersByTimeAsync(0);
      stop1();
      stop2();
      expect(snapshots).toHaveLength(2);
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(1);
      expect(fake.calls.filter((c) => c.ref === refs.listsContaining)).toHaveLength(1);

      store.observe({ kind: "single", identity: "user:9" }, (s) => snapshots.push(s));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(1);
      expect(fake.calls.filter((c) => c.ref === refs.listsContaining)).toHaveLength(2);

      await store.reconcileAuthor(
        owner,
        { screenName: "alice", identity: "user:9" },
        { listIds: ["L1"], observedAt: 10, ownerObservedAt: 10 },
      );
      store.observe({ kind: "bulk" }, (s) => snapshots.push(s));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(1);

      await store.reconcileAuthor(
        { userId: owner.userId, screenName: "" },
        { screenName: "alice", identity: "user:10" },
        { listIds: ["L1"], observedAt: 11, ownerObservedAt: 11 },
      );
      store.observe({ kind: "bulk" }, (s) => snapshots.push(s));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(1);

      await store.reconcileAuthor(
        { userId: owner.userId, screenName: "renamed" },
        { screenName: "alice", identity: "user:11" },
        { listIds: ["L1"], observedAt: 12, ownerObservedAt: 12 },
      );
      store.observe({ kind: "bulk" }, (s) => snapshots.push(s));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(2);

      await store.reconcileAuthor(
        { userId: "200", screenName: "other" },
        { screenName: "bob", identity: "user:12" },
        { listIds: [], observedAt: 13, ownerObservedAt: 13 },
      );
      store.observe({ kind: "bulk" }, (s) => snapshots.push(s));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(3);

      await vi.advanceTimersByTimeAsync(31_000);
      store.observe({ kind: "bulk" }, (s) => snapshots.push(s));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(4);
    });

    it("refreshes stale cached catalog when listsContaining returns a missing listId", async () => {
      const { fake, store } = make();
      fake.queryResults.set(refs.catalog, [{ owner, lists: [{ listId: "L1", name: "Builders" }] }]);
      fake.queryResults.set(refs.listsContaining, [
        { present: true, lastSeenAt: 10, listIds: ["L1"] },
      ]);

      const snapshots: unknown[] = [];
      store.observe({ kind: "single", identity: "user:9" }, (s) => snapshots.push(s));
      await new Promise((resolve) => setTimeout(resolve, 0));

      fake.queryResults.set(refs.catalog, [
        {
          owner,
          lists: [
            { listId: "L1", name: "Builders" },
            { listId: "L2", name: "New" },
          ],
        },
      ]);
      fake.queryResults.set(refs.listsContaining, [
        { present: true, lastSeenAt: 20, listIds: ["L2"] },
      ]);
      store.observe({ kind: "single", identity: "user:9" }, (s) => snapshots.push(s));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(2);
      expect(snapshots[1]).toEqual({
        catalog: [
          {
            owner,
            lists: [
              { id: "L1", name: "Builders" },
              { id: "L2", name: "New" },
            ],
          },
        ],
        memberships: [{ listId: "L2", ownerUserId: "100", present: true, lastSeenAt: 20 }],
      });

      fake.queryResults.set(refs.listsContaining, [
        { listId: "L1", present: true, lastSeenAt: 25 },
        { listId: "L-legacy", ownerUserId: "300", present: false, lastSeenAt: 26 },
      ]);
      store.observe({ kind: "single", identity: "user:9" }, (s) => snapshots.push(s));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fake.calls.filter((c) => c.ref === refs.catalog)).toHaveLength(2);
      expect(snapshots[2]).toMatchObject({
        memberships: [
          { listId: "L1", ownerUserId: "100", present: true, lastSeenAt: 25 },
          { listId: "L-legacy", ownerUserId: "300", present: false, lastSeenAt: 26 },
        ],
      });

      fake.queryResults.set(refs.listsContaining, [
        { listId: "L3", present: true, lastSeenAt: 30 },
      ]);
      let releaseRefresh!: (v: unknown[]) => void;
      let catalogReads = 0;
      const origQuery = fake.query.bind(fake);
      vi.spyOn(fake, "query").mockImplementation(async (ref, args) => {
        if (ref === refs.catalog && ++catalogReads === 1) {
          return new Promise((resolve) => {
            releaseRefresh = resolve;
          });
        }
        return origQuery(ref, args);
      });
      const stopRefresh = store.observe({ kind: "single", identity: "user:10" }, (s) =>
        snapshots.push(s),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      stopRefresh();
      releaseRefresh([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(snapshots).toHaveLength(3);
    });

    it("clears stale in-flight catalog rejection cleanly when invalidated mid-flight", async () => {
      const { fake, store } = make();
      let rejectCatalog!: (reason?: unknown) => void;
      fake.queryResults.set(
        refs.catalog,
        new Promise((_resolve, reject) => {
          rejectCatalog = reject;
        }),
      );
      const snapshots: unknown[] = [];
      store.observe({ kind: "bulk" }, (s) => snapshots.push(s));
      await store.recordAssign(owner, list, { ownerObservedAt: 1, changes: [] });
      rejectCatalog(new Error("late failure"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(snapshots).toEqual([]);
    });

    it("invalidates in-flight catalog and membership reads when a write occurs mid-query", async () => {
      const { fake, store } = make();
      let releaseCatalog!: (v: unknown[]) => void;
      let releaseMemberships!: (v: unknown[]) => void;
      fake.queryResults.set(
        refs.catalog,
        new Promise((resolve) => {
          releaseCatalog = resolve;
        }),
      );
      fake.queryResults.set(
        refs.listsContaining,
        new Promise((resolve) => {
          releaseMemberships = resolve;
        }),
      );
      const snapshots: unknown[] = [];
      store.observe({ kind: "single", identity: "user:9" }, (s) => snapshots.push(s));

      await store.reconcileAuthor(
        owner,
        { screenName: "alice", identity: "user:9" },
        { listIds: [], observedAt: 1, ownerObservedAt: 1 },
      );

      releaseCatalog([{ owner, lists: [] }]);
      releaseMemberships([]);
      await new Promise((resolve) => setTimeout(resolve, 0));

      fake.queryResults.set(refs.catalog, [{ owner, lists: [{ listId: "L1", name: "Fresh" }] }]);
      fake.queryResults.set(refs.listsContaining, []);
      store.observe({ kind: "bulk" }, (s) => snapshots.push(s));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(snapshots[1]).toEqual({
        catalog: [{ owner, lists: [{ id: "L1", name: "Fresh" }] }],
        memberships: [],
      });
    });

    it("decodes grouped and flat wire membership hits against catalog", () => {
      const catalog = [
        { owner, lists: [{ id: "L1", name: "One" }] },
        { owner: { userId: "200", screenName: "alt" }, lists: [{ id: "L2", name: "Two" }] },
      ];
      expect(
        decodeMembershipHits(
          [
            { present: true, lastSeenAt: 10, listIds: ["L1", "L-missing", "L2"] },
            { listId: "L1", present: false, lastSeenAt: 11 },
            { listId: "L-missing", present: true, lastSeenAt: 12 },
            { listId: "L-legacy", ownerUserId: "300", present: true, lastSeenAt: 13 },
          ],
          catalog,
        ),
      ).toEqual([
        { listId: "L1", ownerUserId: "100", present: true, lastSeenAt: 10 },
        { listId: "L2", ownerUserId: "200", present: true, lastSeenAt: 10 },
        { listId: "L1", ownerUserId: "100", present: false, lastSeenAt: 11 },
        { listId: "L-legacy", ownerUserId: "300", present: true, lastSeenAt: 13 },
      ]);
    });
  });
});
