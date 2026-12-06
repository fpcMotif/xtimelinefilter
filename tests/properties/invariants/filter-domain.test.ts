import { describe, expect, test } from "bun:test";

import * as fc from "fast-check";

import { resolveScope } from "@/content/route";
import {
  applyFilterCommand,
  bindingKey,
  isFilterCommand,
  isFilterState,
  MAX_FILTER_PRESETS,
  MAX_FILTER_SCOPE_BINDINGS,
  normalizeFilterState,
  selectionChanged,
  type FilterCommand,
} from "@/core/filter-domain";
import { buildPaletteItems } from "@/core/filter-projection";
import type { FilterMode, FilterState } from "@/core/filter-types";
import { present } from "@/core/narrow";
import { decide } from "@/core/timeline-filter";

import {
  commandArb,
  CRITERION_IDS,
  DEFAULTS,
  facetsArb,
  MODES,
  rawStateArb,
  stateArb,
  uniquePresetStateArb,
} from "./arbitraries";

const run = (state: FilterState, commands: readonly FilterCommand[]): FilterState =>
  commands.reduce(applyFilterCommand, state);

const presetIds = (state: FilterState): string[] => state.presets.map((preset) => preset.id);

const shuffled = (state: FilterState): FilterState => ({
  ...state,
  criteria: Object.fromEntries(Object.entries(state.criteria).toReversed()),
  presets: [],
  scopeBindings: {},
  compactHidden: !state.compactHidden,
});

const listKeyAccepted = (listId: string): boolean => {
  const scope = resolveScope(`/i/lists/${listId}`);
  const key = scope === null ? null : bindingKey(scope);
  return key !== null && isFilterCommand({ type: "unbind-scope", key });
};

describe("filter-domain invariants", () => {
  test("normalizeFilterState is idempotent on any input", () => {
    fc.assert(
      fc.property(fc.oneof(rawStateArb, fc.anything()), (raw) => {
        const once = normalizeFilterState(raw, DEFAULTS);
        expect(normalizeFilterState(once, DEFAULTS)).toEqual(once);
      }),
      { numRuns: 400 },
    );
  });

  test("normalizeFilterState output passes the wire validator", () => {
    fc.assert(
      fc.property(fc.oneof(rawStateArb, fc.anything()), (raw) => {
        expect(isFilterState(normalizeFilterState(raw, DEFAULTS))).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  test("every valid command keeps a normal, wire-valid state with no dangling binding", () => {
    fc.assert(
      fc.property(stateArb, fc.array(commandArb, { maxLength: 8 }), (start, commands) => {
        let state = start;
        for (const command of commands) {
          expect(isFilterCommand(command)).toBe(true);
          state = applyFilterCommand(state, command);
          expect(isFilterState(state)).toBe(true);
          expect(normalizeFilterState(state, DEFAULTS)).toEqual(state);
          const ids = new Set(presetIds(state));
          for (const presetId of Object.values(state.scopeBindings)) {
            expect(ids.has(presetId)).toBe(true);
          }
          expect(state.presets.length).toBeLessThanOrEqual(MAX_FILTER_PRESETS);
          expect(Object.keys(state.scopeBindings).length).toBeLessThanOrEqual(
            MAX_FILTER_SCOPE_BINDINGS,
          );
        }
      }),
      { numRuns: 300 },
    );
  });

  test("cycle has period three for every criterion and start mode (exhaustive)", () => {
    for (const id of CRITERION_IDS) {
      for (const mode of MODES) {
        const start = applyFilterCommand(DEFAULTS, { type: "set-mode", id, mode });
        const cycled = run(start, [
          { type: "cycle", id },
          { type: "cycle", id },
          { type: "cycle", id },
        ]);
        expect(cycled).toEqual(start);
      }
    }
  });

  test("apply-preset restores the selection that save-preset captured", () => {
    const selectionCommand = commandArb.filter((command) =>
      ["cycle", "set-mode", "set-only-my-languages", "set-my-languages"].includes(command.type),
    );
    fc.assert(
      fc.property(
        uniquePresetStateArb,
        fc.array(selectionCommand, { maxLength: 6 }),
        (start, edits) => {
          fc.pre(!presetIds(start).includes("fresh"));
          const saved = applyFilterCommand(start, { type: "save-preset", id: "fresh", name: "x" });
          const restored = applyFilterCommand(run(saved, edits), {
            type: "apply-preset",
            id: "fresh",
          });
          expect(restored.criteria).toEqual(start.criteria);
          expect(restored.onlyMyLanguages).toBe(start.onlyMyLanguages);
          expect(restored.myLanguages).toEqual(start.myLanguages);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("unbind-scope undoes bind-scope on a fresh key", () => {
    fc.assert(
      fc.property(uniquePresetStateArb, (state) => {
        fc.pre(state.presets.length > 0 && !Object.hasOwn(state.scopeBindings, "home"));
        const bound = applyFilterCommand(state, {
          type: "bind-scope",
          key: "home",
          presetId: present(state.presets[0]).id,
        });
        expect(applyFilterCommand(bound, { type: "unbind-scope", key: "home" })).toEqual(state);
      }),
      { numRuns: 300 },
    );
  });

  test("selectionChanged is symmetric, and false implies identical verdicts", () => {
    fc.assert(
      fc.property(
        stateArb,
        fc.oneof(
          stateArb.map((other) => ({ other })),
          fc.constant(null),
        ),
        fc.array(facetsArb, { minLength: 1, maxLength: 4 }),
        (a, pick, facets) => {
          const b = pick === null ? shuffled(a) : pick.other;
          expect(selectionChanged(a, b)).toBe(selectionChanged(b, a));
          if (!selectionChanged(a, b)) {
            for (const facet of facets) expect(decide(facet, a)).toBe(decide(facet, b));
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  test("unique preset ids give unique palette ids", () => {
    fc.assert(
      fc.property(uniquePresetStateArb, (state) => {
        const ids = buildPaletteItems(state).map((item) => item.id);
        expect(new Set(ids).size).toBe(ids.length);
      }),
    );
  });

  test("preset ids stay unique after any valid command sequence", () => {
    fc.assert(
      fc.property(uniquePresetStateArb, fc.array(commandArb, { maxLength: 6 }), (start, cmds) => {
        const ids = presetIds(run(start, cmds));
        expect(new Set(ids).size).toBe(ids.length);
      }),
    );
  });

  test("a restore with two presets sharing one id keeps the first", () => {
    const preset = { id: "p1", name: "", criteria: {}, onlyMyLanguages: false };
    const command: FilterCommand = {
      type: "restore",
      state: { ...DEFAULTS, presets: [preset, { ...preset, name: "b" }] },
    };
    expect(isFilterCommand(command)).toBe(true);
    const ids = presetIds(applyFilterCommand(DEFAULTS, command));
    expect(ids).toEqual(["p1"]);
  });

  test("bindingKey of any home or profile route is a valid scope key", () => {
    const handle = fc.stringMatching(/^[A-Za-z0-9_]{1,15}$/);
    const tab = fc.constantFrom("", "/", "/likes", "/media", "/with_replies");
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("/home"),
          fc.tuple(handle, tab).map(([h, t]) => `/${h}${t}`),
        ),
        (path) => {
          const scope = resolveScope(path);
          const key = scope === null ? null : bindingKey(scope);
          if (key !== null) {
            expect(isFilterCommand({ type: "unbind-scope", key })).toBe(true);
          }
        },
      ),
    );
  });

  test("List routes with 1 to 20 digits yield accepted keys (exhaustive over length)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }).chain((n) => fc.stringMatching(new RegExp(`^\\d{${n}}$`))),
        (listId) => {
          expect(listKeyAccepted(listId)).toBe(true);
        },
      ),
    );
  });

  test.failing("counterexample: a 21-digit List route yields a key the validator rejects", () => {
    expect(listKeyAccepted("000000000000000000000")).toBe(true);
  });

  test("normalized criteria never store off and only hold catalog ids", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string(), fc.constantFrom<FilterMode | 3>("off", "only", "hide", 3)),
        (criteria) => {
          const state = normalizeFilterState({ criteria }, DEFAULTS);
          for (const [id, mode] of Object.entries(state.criteria)) {
            expect(CRITERION_IDS).toContain(id);
            expect(mode).not.toBe("off");
          }
        },
      ),
    );
  });

  test("clear-active resets criteria and onlyMyLanguages, preserves other fields, and is idempotent", () => {
    const clear: FilterCommand = { type: "clear-active" };
    expect(isFilterCommand(clear)).toBe(true);
    fc.assert(
      fc.property(stateArb, (state) => {
        const cleared = applyFilterCommand(state, clear);
        expect(isFilterState(cleared)).toBe(true);
        expect(normalizeFilterState(cleared, DEFAULTS)).toEqual(cleared);
        expect(cleared.criteria).toEqual({});
        expect(cleared.onlyMyLanguages).toBe(false);
        expect(cleared.enabled).toBe(state.enabled);
        expect(cleared.myLanguages).toEqual(state.myLanguages);
        expect(cleared.linkRules).toEqual(state.linkRules);
        expect(cleared.presets).toEqual(state.presets);
        expect(cleared.compactHidden).toBe(state.compactHidden);
        expect(cleared.scopeBindings).toEqual(state.scopeBindings);
        if (Object.keys(state.criteria).length === 0 && !state.onlyMyLanguages) {
          expect(cleared).toBe(state);
        }
        expect(applyFilterCommand(cleared, clear)).toBe(cleared);
      }),
      { numRuns: 300 },
    );
  });
});
