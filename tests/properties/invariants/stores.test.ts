import { describe, expect, test } from "bun:test";

import * as fc from "fast-check";

import {
  beginCacheObservation,
  compareCacheObservations,
  decideCacheObservation,
  rotateCacheObservationClock,
  type CacheObservation,
} from "@/core/cache-observation";
import { present } from "@/core/narrow";
import { createSelectionStore } from "@/core/selection-store";
import {
  isReactiveStorageKey,
  LOCAL_STORAGE_KEYS,
  STORAGE_KEYS,
  SYNC_STORAGE_KEYS,
} from "@/core/storage-keys";
import type { ToastTimers } from "@/core/toast-store";
import { createUndoRegistry } from "@/core/undo";

type SelectionOp =
  | { op: "add" | "toggle"; name: string; userId?: string }
  | { op: "remove"; name: string }
  | { op: "clear" };

const nameArb = fc.constantFrom("Jack", "jack", "JACK", "ann", "Ann", "bo");
const selectionOpArb: fc.Arbitrary<SelectionOp> = fc.oneof(
  fc.record({
    op: fc.constantFrom("add" as const, "toggle" as const),
    name: nameArb,
    userId: fc.option(fc.constantFrom("1", "2"), { nil: undefined }),
  }),
  fc.record({ op: fc.constant("remove" as const), name: nameArb }),
  fc.record({ op: fc.constant("clear" as const) }),
);

const fakeTimers = () => {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: ToastTimers = {
    setTimer: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id) => {
      pending.delete(id);
    },
  };
  const advance = (ms: number): void => {
    now += ms;
    for (const [id, timer] of [...pending].toSorted((a, b) => a[1].at - b[1].at)) {
      if (timer.at <= now && pending.has(id)) {
        pending.delete(id);
        timer.fn();
      }
    }
  };
  return { timers, advance, now: () => now };
};

type UndoOp =
  | { op: "arm"; window: number }
  | { op: "handle"; index: number }
  | { op: "trigger" }
  | { op: "disarm" }
  | { op: "advance"; ms: number };

const undoOpArb: fc.Arbitrary<UndoOp> = fc.oneof(
  fc.record({ op: fc.constant("arm" as const), window: fc.integer({ min: 1, max: 20 }) }),
  fc.record({ op: fc.constant("handle" as const), index: fc.nat({ max: 6 }) }),
  fc.record({ op: fc.constant("trigger" as const) }),
  fc.record({ op: fc.constant("disarm" as const) }),
  fc.record({ op: fc.constant("advance" as const), ms: fc.integer({ min: 1, max: 15 }) }),
);

const UUIDS = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
];

describe("selection-store invariants", () => {
  test("matches a case-folded map model under any op sequence", () => {
    fc.assert(
      fc.property(fc.array(selectionOpArb, { maxLength: 20 }), (ops) => {
        const store = createSelectionStore();
        const model = new Map<string, string>();
        for (const step of ops) {
          if (step.op === "clear") {
            store.clear();
            model.clear();
            continue;
          }
          const key = step.name.toLowerCase();
          if (step.op === "remove") {
            store.remove(step.name);
            model.delete(key);
          } else if (step.op === "add") {
            store.add({ screenName: step.name, userId: step.userId });
            if (!model.has(key)) model.set(key, step.name);
          } else {
            store.toggle({ screenName: step.name, userId: step.userId });
            if (model.has(key)) model.delete(key);
            else model.set(key, step.name);
          }
          const listed = store.list();
          expect(store.count.value).toBe(listed.length);
          expect(new Set(listed.map((a) => a.screenName.toLowerCase())).size).toBe(listed.length);
          expect(listed.map((a) => a.screenName).toSorted()).toEqual(
            [...model.values()].toSorted(),
          );
          for (const name of ["jack", "ann", "bo"]) {
            expect(store.isSelected(name.toUpperCase())).toBe(model.has(name));
          }
        }
      }),
    );
  });
});

describe("undo invariants", () => {
  test("each entry runs at most once, Z reaches only the live latest entry, never an older one", () => {
    fc.assert(
      fc.property(fc.array(undoOpArb, { maxLength: 25 }), (ops) => {
        const clock = fakeTimers();
        const registry = createUndoRegistry(clock.timers);
        const runs: number[] = [];
        const handles: Array<{ run: () => boolean }> = [];
        const model: Array<{ deadline: number; spent: boolean }> = [];
        let latest: number | null = null;
        const expire = (): void => {
          model.forEach((entry, index) => {
            if (!entry.spent && entry.deadline <= clock.now()) {
              entry.spent = true;
              if (latest === index) latest = null;
            }
          });
        };
        for (const step of ops) {
          if (step.op === "arm") {
            const index = handles.length;
            handles.push(registry.arm(() => runs.push(index), step.window));
            model.push({ deadline: clock.now() + step.window, spent: false });
            latest = index;
          } else if (step.op === "advance") {
            clock.advance(step.ms);
            expire();
          } else if (step.op === "handle") {
            const handle = handles[step.index];
            if (!handle) continue;
            const entry = present(model[step.index]);
            const before = runs.length;
            expect(handle.run()).toBe(!entry.spent);
            if (!entry.spent) {
              expect(runs.slice(before)).toEqual([step.index]);
              entry.spent = true;
              if (latest === step.index) latest = null;
            } else expect(runs.length).toBe(before);
          } else if (step.op === "trigger") {
            const before = runs.length;
            const target = latest;
            expect(registry.trigger()).toBe(target !== null);
            if (target !== null) {
              expect(runs.slice(before)).toEqual([target]);
              present(model[target]).spent = true;
              latest = null;
            } else expect(runs.length).toBe(before);
          } else {
            if (latest !== null) present(model[latest]).spent = true;
            latest = null;
            registry.disarm();
          }
        }
        expect(new Set(runs).size).toBe(runs.length);
      }),
      { numRuns: 400 },
    );
  });
});

describe("cache-observation invariants", () => {
  test("successive tokens strictly increase within an epoch", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), (steps) => {
        let clock: unknown = undefined;
        let previous: CacheObservation | null = null;
        let mint = 0;
        for (let i = 0; i < steps; i += 1) {
          const next = beginCacheObservation(clock, () => present(UUIDS[mint++ % UUIDS.length]));
          if (previous && previous.epoch === next.observation.epoch) {
            expect(compareCacheObservations(previous, next.observation)).toBe(-1);
          }
          previous = next.observation;
          clock = next.clock;
        }
      }),
    );
  });

  test("compare is antisymmetric and reflexive on same-epoch tokens", () => {
    const token = fc.record({ epoch: fc.constantFrom(...UUIDS), sequence: fc.nat({ max: 5 }) });
    fc.assert(
      fc.property(token, token, (a, b) => {
        const ab = compareCacheObservations(a, b);
        const ba = compareCacheObservations(b, a);
        if (a.epoch !== b.epoch) expect(ab).toBeNull();
        else expect(ab).toBe(ba === null ? null : ba === 0 ? 0 : ba === 1 ? -1 : 1);
        expect(compareCacheObservations(a, a)).toBe(0);
      }),
    );
  });

  test("an older token never overwrites a newer stored row, and a rotation fences all old tokens", () => {
    const seq = fc.nat({ max: 6 });
    fc.assert(
      fc.property(seq, seq, seq, (clockSeq, storedSeq, attemptSeq) => {
        const epoch = present(UUIDS[0]);
        const clock = { epoch, sequence: clockSeq };
        const decision = decideCacheObservation(
          clock,
          { epoch, sequence: storedSeq },
          { epoch, sequence: attemptSeq },
        );
        if (storedSeq <= clockSeq && attemptSeq < storedSeq) expect(decision).toBe("existing");
        const rotated = rotateCacheObservationClock({ schema: 1, ...clock }, () =>
          present(UUIDS[1]),
        );
        expect(
          decideCacheObservation(
            rotated,
            { epoch, sequence: storedSeq },
            { epoch, sequence: attemptSeq },
          ),
        ).toBe("empty");
      }),
    );
  });
});

describe("storage-keys invariants", () => {
  test("keys are distinct and only settings, mirror status and filter are reactive (exhaustive)", () => {
    const keys = Object.values(STORAGE_KEYS);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(LOCAL_STORAGE_KEYS).size).toBe(LOCAL_STORAGE_KEYS.length);
    expect(new Set(SYNC_STORAGE_KEYS).size).toBe(SYNC_STORAGE_KEYS.length);
    const reactive = (["local", "sync"] as const).flatMap((area) =>
      keys.filter((key) => isReactiveStorageKey(area, key)).map((key) => `${area}:${key}`),
    );
    expect(reactive.toSorted()).toEqual(
      [
        `local:${STORAGE_KEYS.settings}`,
        `local:${STORAGE_KEYS.mirrorStatus}`,
        `sync:${STORAGE_KEYS.filter}`,
      ].toSorted(),
    );
  });
});
