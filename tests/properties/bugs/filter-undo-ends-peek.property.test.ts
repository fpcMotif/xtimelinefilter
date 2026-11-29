import { describe, expect, it } from "bun:test";

import * as fc from "fast-check";

import { CRITERIA } from "@/core/filter-criteria";
import { createFilterStore, type FilterStore } from "@/core/filter-store";
import type { FilterMode, FilterState } from "@/core/filter-types";

import { createMemoryArea } from "../../helpers/chrome-fake";

type Step =
  | { kind: "cycle"; id: string }
  | { kind: "set-mode"; id: string; mode: FilterMode }
  | { kind: "set-enabled"; on: boolean }
  | { kind: "set-only-my-languages"; on: boolean }
  | { kind: "peek" }
  | { kind: "snapshot" }
  | { kind: "undo" };

interface UndoFace {
  store: FilterStore;
  restore: (state: FilterState) => void;
}

const criterionId = fc.constantFrom(...CRITERIA.slice(0, 6).map((criterion) => criterion.id));

const step: fc.Arbitrary<Step> = fc.oneof(
  criterionId.map((id) => ({ kind: "cycle" as const, id })),
  fc
    .tuple(criterionId, fc.constantFrom<FilterMode>("off", "only", "hide"))
    .map(([id, mode]) => ({ kind: "set-mode" as const, id, mode })),
  fc.boolean().map((on) => ({ kind: "set-enabled" as const, on })),
  fc.boolean().map((on) => ({ kind: "set-only-my-languages" as const, on })),
  fc.constant({ kind: "peek" as const }),
  fc.constant({ kind: "peek" as const }),
  fc.constant({ kind: "snapshot" as const }),
  fc.constant({ kind: "undo" as const }),
);

function undoEndsPeekProperty(open: () => UndoFace) {
  return fc.property(fc.array(step, { minLength: 1, maxLength: 24 }), (plan) => {
    const { store, restore } = open();
    let snapshot: FilterState | undefined;
    try {
      for (const next of plan) {
        switch (next.kind) {
          case "cycle":
            store.cycle(next.id);
            break;
          case "set-mode":
            store.setMode(next.id, next.mode);
            break;
          case "set-enabled":
            store.setEnabled(next.on);
            break;
          case "set-only-my-languages":
            store.setOnlyMyLanguages(next.on);
            break;
          case "peek":
            store.setRevealed(true);
            continue;
          case "snapshot":
            snapshot = store.state.value;
            continue;
          case "undo":
            if (snapshot === undefined) continue;
            restore(snapshot);
            expect(store.state.value).toEqual(snapshot);
            break;
        }
        expect(store.revealed.value).toBe(false);
      }
    } finally {
      store.dispose();
    }
  });
}

const openStore = (): FilterStore =>
  createFilterStore({ navLanguages: ["en"], storage: createMemoryArea() });

describe("bug ee5f642: undo is a selection edit, so it ends a 'show all' peek", () => {
  it("after every selection edit, undo included, the timeline is filtered again", () => {
    fc.assert(
      undoEndsPeekProperty(() => {
        const store = openStore();
        return { store, restore: (state) => store.restore(state) };
      }),
      { numRuns: 150 },
    );
  });

  it("red proof: the property fails when restore leaves the peek on, as before the fix", () => {
    expect(() =>
      fc.assert(
        undoEndsPeekProperty(() => {
          const store = openStore();
          return {
            store,
            restore(state) {
              const peeking = store.revealed.value;
              store.restore(state);
              if (peeking) store.setRevealed(true);
            },
          };
        }),
        { numRuns: 150 },
      ),
    ).toThrow();
  });
});
