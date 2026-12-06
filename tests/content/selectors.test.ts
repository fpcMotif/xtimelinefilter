import { describe, expect, it } from "bun:test";

import * as selectorsMod from "@/content/selectors";
import {
  CaptureSelectors,
  FacetSelectors,
  PERMALINK_RE,
  REBUILT_APP,
  Selectors,
} from "@/content/selectors";

function isSelectorTable(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([, entry]) => typeof entry === "string");
}

describe("selector tables — every exported CSS selector is valid CSS", () => {
  it("document.querySelector rejects malformed selectors (guard check)", () => {
    expect(() => document.querySelector("[data-testid=")).toThrow();
  });

  it("validates every entry in Selectors, FacetSelectors, CaptureSelectors, and any DriverSelectors", () => {
    const tables: Array<[string, Record<string, string>]> = [
      ["Selectors", Selectors],
      ["FacetSelectors", FacetSelectors],
      ["CaptureSelectors", CaptureSelectors],
    ];

    // Pick up DriverSelectors (and any future *Selectors table) automatically when exported.
    for (const [exportName, value] of Object.entries(selectorsMod)) {
      if (
        exportName.endsWith("Selectors") &&
        !tables.some(([existing]) => existing === exportName) &&
        isSelectorTable(value)
      ) {
        tables.push([exportName, value]);
      }
    }

    expect(() => document.querySelector(REBUILT_APP)).not.toThrow();

    let checkedCount = 0;
    for (const [tableName, table] of tables) {
      const entries = Object.entries(table);
      expect(entries.length, `${tableName} should not be empty`).toBeGreaterThan(0);
      for (const [key, selector] of entries) {
        expect(selector.trim().length, `${tableName}.${key} must be non-empty`).toBeGreaterThan(0);
        expect(
          () => document.querySelector(selector),
          `${tableName}.${key} is invalid CSS: ${selector}`,
        ).not.toThrow();
        checkedCount += 1;
      }
    }
    expect(checkedCount).toBeGreaterThanOrEqual(20);
  });
});

describe("PERMALINK_RE — handle and status id boundaries", () => {
  it("accepts 1-character and 20-character handles with digits and underscores", () => {
    const oneChar = PERMALINK_RE.exec("/a/status/1");
    expect(oneChar?.[1]).toBe("a");
    expect(oneChar?.[2]).toBe("1");

    const twentyChars = "A_1234567890abcdefgZ";
    expect(twentyChars.length).toBe(20);
    const maxHandle = PERMALINK_RE.exec(`/${twentyChars}/status/1234567890123456789`);
    expect(maxHandle?.[1]).toBe(twentyChars);
    expect(maxHandle?.[2]).toBe("1234567890123456789");
  });

  it("accepts X's anonymous /i/status/1 canonical permalink shape", () => {
    const match = PERMALINK_RE.exec("/i/status/1");
    expect(match?.[1]).toBe("i");
    expect(match?.[2]).toBe("1");
  });

  it("accepts trailing path segments after the status id (e.g. /photo/1)", () => {
    const match = PERMALINK_RE.exec("/alice/status/42/photo/1");
    expect(match?.[1]).toBe("alice");
    expect(match?.[2]).toBe("42");
  });

  it("rejects 21-character handles, hyphens, empty handles, and non-numeric status ids", () => {
    const twentyOneChars = "a".repeat(21);
    expect(PERMALINK_RE.test(`/${twentyOneChars}/status/1`)).toBe(false);
    expect(PERMALINK_RE.test("/alice-bob/status/123")).toBe(false);
    expect(PERMALINK_RE.test("//status/123")).toBe(false);
    expect(PERMALINK_RE.test("/alice/status/")).toBe(false);
    expect(PERMALINK_RE.test("/alice/status/abc")).toBe(false);
    expect(PERMALINK_RE.test("alice/status/123")).toBe(false);
  });
});
