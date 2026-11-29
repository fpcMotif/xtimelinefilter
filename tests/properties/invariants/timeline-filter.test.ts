import { describe, expect, test } from "bun:test";

import * as fc from "fast-check";

import { CRITERIA_BY_ID } from "@/core/filter-criteria";
import { activeCriteriaCount } from "@/core/filter-projection";
import type { Facets } from "@/core/filter-types";
import { present } from "@/core/narrow";
import { decide } from "@/core/timeline-filter";

import { CRITERION_IDS, DEFAULTS, facetsArb, stateArb } from "./arbitraries";

const flags = ["hasText", "hasPhoto", "hasVideo", "hasQuote", "hasLink"] as const;

const allFlagFacets = (): Facets[] =>
  Array.from({ length: 1 << flags.length }, (_, bits) => {
    const facets: Facets = {
      hasText: false,
      hasPhoto: false,
      hasVideo: false,
      hasQuote: false,
      hasLink: false,
      linkHosts: [],
      role: null,
      lang: null,
      liked: false,
    };
    flags.forEach((flag, index) => {
      facets[flag] = (bits & (1 << index)) !== 0;
    });
    return facets;
  });

describe("timeline-filter invariants", () => {
  test("fails open: no criteria and no language gate always shows", () => {
    fc.assert(
      fc.property(facetsArb, stateArb, (facets, state) => {
        expect(decide(facets, { ...state, criteria: {}, onlyMyLanguages: false })).toBe("show");
      }),
    );
  });

  test("hide wins: a matching hide criterion hides whatever else is set", () => {
    fc.assert(
      fc.property(facetsArb, stateArb, fc.constantFrom(...CRITERION_IDS), (facets, state, id) => {
        fc.pre(present(CRITERIA_BY_ID.get(id)).matches(facets, state));
        expect(decide(facets, { ...state, criteria: { ...state.criteria, [id]: "hide" } })).toBe(
          "hide",
        );
      }),
      { numRuns: 400 },
    );
  });

  test("turning a criterion from off to hide never reveals a post", () => {
    fc.assert(
      fc.property(facetsArb, stateArb, fc.constantFrom(...CRITERION_IDS), (facets, state, id) => {
        fc.pre(state.criteria[id] === undefined);
        if (decide(facets, state) === "hide") {
          expect(decide(facets, { ...state, criteria: { ...state.criteria, [id]: "hide" } })).toBe(
            "hide",
          );
        }
      }),
      { numRuns: 400 },
    );
  });

  test("unknown criterion ids are inert", () => {
    fc.assert(
      fc.property(
        facetsArb,
        stateArb,
        fc.string().filter((id) => !CRITERIA_BY_ID.has(id)),
        fc.constantFrom<"only" | "hide">("only", "hide"),
        (facets, state, id, mode) => {
          const noisy = { ...state, criteria: { ...state.criteria, [id]: mode } };
          expect(decide(facets, noisy)).toBe(decide(facets, state));
        },
      ),
    );
  });

  test("the language gate ignores the case of the post's lang tag", () => {
    fc.assert(
      fc.property(facetsArb, stateArb, (facets, state) => {
        fc.pre(facets.lang !== null);
        const upper = { ...facets, lang: present(facets.lang).toUpperCase() };
        expect(decide(upper, state)).toBe(decide(facets, state));
      }),
    );
  });

  test("kind:text excludes every other kind (exhaustive over 32 flag sets)", () => {
    const others = ["kind:photo", "kind:video", "kind:quote", "kind:link"];
    for (const facets of allFlagFacets()) {
      if (!present(CRITERIA_BY_ID.get("kind:text")).matches(facets, DEFAULTS)) continue;
      for (const id of others)
        expect(present(CRITERIA_BY_ID.get(id)).matches(facets, DEFAULTS)).toBe(false);
    }
  });

  test("active count is bounded by the catalog plus the language gate", () => {
    fc.assert(
      fc.property(stateArb, (state) => {
        const count = activeCriteriaCount(state);
        expect(count).toBeGreaterThanOrEqual(0);
        expect(count).toBeLessThanOrEqual(CRITERION_IDS.length + 1);
      }),
    );
  });
});
