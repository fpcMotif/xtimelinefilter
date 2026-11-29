import { describe, expect, it } from "bun:test";

import * as fc from "fast-check";

import { isRecord } from "@/core/is-record";
import type { StorageLike } from "@/core/storage-areas";
import { syncedStore } from "@/core/synced-store";

interface Shape {
  a: number;
  b: string;
}

interface StoreFace {
  hydrate: () => Promise<void>;
  current: () => Shape;
  write: (next: Shape) => Promise<unknown>;
}

interface WriteStep {
  accepted: boolean;
  awaitPrevious: boolean;
}

const KEY = "lasso:property-synced-store";
const DEFAULTS: Shape = { a: 0, b: "default" };
const SEED: Shape = { a: -1, b: "seed" };

function scriptedArea(outcomes: readonly boolean[]): StorageLike & { stored: () => unknown } {
  const data: Record<string, unknown> = { [KEY]: SEED };
  let call = 0;
  return {
    stored: () => data[KEY],
    async get() {
      return { [KEY]: data[KEY] };
    },
    async set(items) {
      const accepted = outcomes[call] ?? true;
      call += 1;
      if (!accepted) throw new Error("QUOTA_BYTES_PER_ITEM quota exceeded");
      Object.assign(data, items);
    },
  };
}

const steps = fc.array(fc.record({ accepted: fc.boolean(), awaitPrevious: fc.boolean() }), {
  minLength: 1,
  maxLength: 8,
});

function rollbackProperty(create: (area: StorageLike) => StoreFace) {
  return fc.asyncProperty(steps, async (plan: WriteStep[]) => {
    const area = scriptedArea(plan.map((step) => step.accepted));
    const store = create(area);
    await store.hydrate();

    const inFlight: Promise<unknown>[] = [];
    for (const [index, step] of plan.entries()) {
      if (step.awaitPrevious) await Promise.allSettled(inFlight);
      const next = { a: index + 1, b: `write-${index}` };
      inFlight.push(store.write(next));
      expect(store.current()).toEqual(next);
    }
    await Promise.allSettled(inFlight);

    const lastAccepted = plan.findLastIndex((step) => step.accepted);
    const authority =
      lastAccepted === -1 ? SEED : { a: lastAccepted + 1, b: `write-${lastAccepted}` };
    expect(area.stored()).toEqual(authority);
    expect(store.current()).toEqual(authority);
  });
}

function preFixStore(area: StorageLike): StoreFace {
  let cache = DEFAULTS;
  return {
    async hydrate() {
      const stored = (await area.get(KEY))[KEY];
      cache = { ...DEFAULTS, ...(isRecord(stored) ? stored : {}) };
    },
    current: () => cache,
    async write(next) {
      cache = next;
      await area.set({ [KEY]: next });
    },
  };
}

describe("bug 4078d6f: a rejected syncedStore write rolls back", () => {
  it("after any mix of accepted and rejected writes, current() equals what storage last accepted", async () => {
    await fc.assert(
      rollbackProperty((area) => syncedStore<Shape>(KEY, DEFAULTS, area)),
      { numRuns: 100 },
    );
  });

  it("red proof: the property fails against the pre-fix write that kept the poisoned cache", async () => {
    await expect(fc.assert(rollbackProperty(preFixStore), { numRuns: 100 })).rejects.toThrow();
  });
});
