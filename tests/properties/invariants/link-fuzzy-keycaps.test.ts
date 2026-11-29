import { describe, expect, test } from "bun:test";

import * as fc from "fast-check";

import { DEFAULT_KEYMAP } from "@/content/keyboard";
import { fuzzyRank, fuzzyScore } from "@/core/fuzzy";
import { keycaps } from "@/core/keycaps";
import { classifyHost } from "@/core/link-classifier";
import { present } from "@/core/narrow";

import { LINK_DESTS } from "./arbitraries";

const label = fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,6}[a-z0-9])?$/);
const host = fc
  .tuple(fc.array(label, { minLength: 1, maxLength: 3 }), fc.stringMatching(/^[a-z]{2,4}$/))
  .map(([labels, tld]) => [...labels, tld].join("."));
const defaultHosts = [
  "arxiv.org",
  "news.ycombinator.com",
  "reddit.com",
  "youtube.com",
  "youtu.be",
  "github.com",
];

const embeddings = (query: string, text: string): number[][] => {
  if (query.length === 0) return [[]];
  const out: number[][] = [];
  const walk = (qi: number, from: number, picked: number[]): void => {
    if (qi === query.length) {
      out.push(picked);
      return;
    }
    for (let i = from; i < text.length; i += 1) {
      if (text[i] === query[qi]) walk(qi + 1, i + 1, [...picked, i]);
    }
  };
  walk(0, 0, []);
  return out;
};

const words = (alphabet: string, max: number): string[] => {
  const out = [""];
  let layer = [""];
  for (let n = 1; n <= max; n += 1) {
    layer = layer.flatMap((word) => alphabet.split("").map((ch) => word + ch));
    out.push(...layer);
  }
  return out;
};

describe("link-classifier invariants", () => {
  test("classifyHost is total and never throws on any string", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (input) => {
        expect(LINK_DESTS).toContain(classifyHost(input));
      }),
      { numRuns: 500 },
    );
  });

  test("a full URL and its bare host classify the same", () => {
    fc.assert(
      fc.property(fc.oneof(host, fc.constantFrom(...defaultHosts)), fc.boolean(), (h, upper) => {
        const bare = upper ? h.toUpperCase() : h;
        expect(classifyHost(`https://${bare}/path?q=1`)).toBe(classifyHost(bare));
      }),
      { numRuns: 400 },
    );
  });

  test("subdomains of a built-in host inherit its destination", () => {
    fc.assert(
      fc.property(label, fc.constantFrom(...defaultHosts), (sub, h) => {
        expect(classifyHost(`${sub}.${h}`)).toBe(classifyHost(h));
      }),
    );
  });

  test("a matching user rule wins over the built-in table", () => {
    fc.assert(
      fc.property(fc.constantFrom(...defaultHosts), fc.constantFrom(...LINK_DESTS), (h, dest) => {
        expect(classifyHost(`https://www.${h}/x`, [{ host: h.toUpperCase(), dest }])).toBe(dest);
      }),
    );
  });
});

describe("fuzzy invariants", () => {
  test("score is the end position of the leftmost embedding, minimal over all (exhaustive, |q|<=3, |t|<=6, {a,b})", () => {
    const queries = words("ab", 3);
    const texts = words("ab", 6);
    for (const query of queries) {
      for (const text of texts) {
        const all = embeddings(query, text);
        const score = fuzzyScore(query, text);
        if (all.length === 0) {
          expect(score).toBeNull();
          continue;
        }
        const ends = all.map((picked) => (picked.at(-1) ?? -1) + 1 - query.length);
        expect(score).toBe(Math.min(...ends));
      }
    }
  });

  test("fuzzyRank returns exactly the matching items, each once", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 3 }),
        fc.array(fc.string({ maxLength: 6 }), { maxLength: 8 }),
        (query, items) => {
          const ranked = fuzzyRank(query, items, (item) => item);
          const q = query.trim().toLowerCase();
          const expected = q
            ? items.filter((item) => fuzzyScore(q, item.toLowerCase()) !== null)
            : items;
          expect(ranked.toSorted()).toEqual(expected.toSorted());
        },
      ),
    );
  });

  test("a BMP query scores 0 against itself", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme-ascii" }), (q) => {
        expect(fuzzyScore(q, q)).toBe(0);
      }),
    );
  });

  test("an exact match with an astral character scores 0", () => {
    expect(fuzzyScore("😀a", "😀a")).toBe(0);
  });

  test.failing(
    "counterexample: 'Lower = tighter' fails, a scattered match ties a contiguous one",
    () => {
      expect(present(fuzzyScore("ab", "a___b"))).toBeGreaterThan(
        present(fuzzyScore("ab", "___ab")),
      );
    },
  );
});

describe("keycaps invariants", () => {
  test("every default binding renders one cap per key, with mac glyphs for modifiers", () => {
    for (const { combo } of DEFAULT_KEYMAP) {
      const parts = combo.split("+");
      expect(keycaps(combo, "other")).toHaveLength(parts.length);
      const mac = keycaps(combo, "mac");
      expect(mac).toHaveLength(parts.length);
      for (const cap of mac) expect(["Alt", "Shift", "Meta", "Ctrl"]).not.toContain(cap);
    }
  });

  test("a combo whose key is '+' keeps that key", () => {
    expect(keycaps("Alt++", "other")).toEqual(["Alt", "+"]);
  });
});
