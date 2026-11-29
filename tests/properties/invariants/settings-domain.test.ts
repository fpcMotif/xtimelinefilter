import { describe, expect, test } from "bun:test";

import * as fc from "fast-check";

import { isRecord } from "@/core/is-record";
import { decodeSettingsPatch, encodeSettingsPatch } from "@/core/protocol";
import type { SettingsWirePatch } from "@/core/protocol/settings";
import {
  encodeSettings,
  normalizeSettings,
  sameSettings,
  transitionSettings,
  type SettingsPatch,
} from "@/core/settings-domain";

function isWirePatch(value: unknown): value is SettingsWirePatch {
  return isRecord(value);
}

function overTheWire(patch: SettingsPatch): SettingsPatch {
  const parsed: unknown = JSON.parse(JSON.stringify(encodeSettingsPatch(patch)));
  if (!isWirePatch(parsed)) throw new TypeError("wire patch is not an object");
  return decodeSettingsPatch(parsed);
}

const maybe = <T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | undefined | null | number> =>
  fc.oneof(arb, fc.constant(undefined), fc.constant(null), fc.constant(7));

const rawSettingsArb = fc.record(
  {
    backend: maybe(fc.constantFrom("rest", "dom", "graphql", "x")),
    defaultList: maybe(
      fc.record({ ownerUserId: fc.constantFrom("1", " ", ""), listId: fc.constantFrom("9", "") }),
    ),
    defaultListId: maybe(fc.constantFrom("9", " ", "")),
    defaultFolderId: maybe(fc.constantFrom("fld_a", "ask", " ")),
    activation: maybe(fc.constantFrom("auto", "on-demand", "never")),
    highContrast: maybe(fc.boolean()),
    convexUrl: maybe(fc.constantFrom("https://a.convex.cloud", "https://b.convex.cloud", " ")),
    convexDeviceKey: maybe(fc.constantFrom("k1", "k2", "")),
    mirrorConfigId: maybe(fc.constantFrom("m1", "m2", "")),
    surfaces: maybe(fc.record({ pill: maybe(fc.boolean()), palette: maybe(fc.boolean()) })),
    pillPosition: maybe(
      fc.record({
        x: fc.oneof(fc.double(), fc.integer({ min: -5, max: 2_000_000 })),
        y: fc.oneof(fc.double(), fc.integer({ min: -5, max: 2_000_000 })),
      }),
    ),
    paletteHotkey: maybe(fc.constantFrom("mod+k", " ", "a".repeat(200))),
  },
  { requiredKeys: [] },
);

const patchArb: fc.Arbitrary<SettingsPatch> = fc.record(
  {
    backend: fc.option(fc.constantFrom("rest", "dom", "graphql"), { nil: undefined }),
    defaultFolderId: fc.option(fc.constantFrom("fld_b", "ask"), { nil: undefined }),
    activation: fc.option(fc.constantFrom("auto", "on-demand"), { nil: undefined }),
    highContrast: fc.option(fc.boolean(), { nil: undefined }),
    convexUrl: fc.option(fc.constantFrom("https://a.convex.cloud", "https://c.convex.cloud"), {
      nil: undefined,
    }),
    convexDeviceKey: fc.option(fc.constantFrom("k1", "k3"), { nil: undefined }),
    surfaces: fc.record(
      {
        pill: fc.option(fc.boolean(), { nil: undefined }),
        palette: fc.option(fc.boolean(), { nil: undefined }),
      },
      { requiredKeys: [] },
    ),
    pillPosition: fc.record(
      {
        x: fc.option(fc.integer({ min: 0, max: 900 }), { nil: undefined }),
        y: fc.option(fc.integer({ min: 0, max: 900 }), { nil: undefined }),
      },
      { requiredKeys: [] },
    ),
    paletteHotkey: fc.option(fc.constantFrom("mod+j"), { nil: undefined }),
  },
  { requiredKeys: [] },
);

const minter = (): (() => string) => {
  let n = 0;
  return () => `mint-${(n += 1)}`;
};

describe("settings-domain invariants", () => {
  test("normalizeSettings is idempotent", () => {
    fc.assert(
      fc.property(fc.oneof(rawSettingsArb, fc.anything()), (raw) => {
        const once = normalizeSettings(raw);
        expect(sameSettings(normalizeSettings(once), once)).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  test("decode(encode(settings)) round-trips every normalized settings value", () => {
    fc.assert(
      fc.property(rawSettingsArb, (raw) => {
        const settings = normalizeSettings(raw);
        expect(sameSettings(normalizeSettings(encodeSettings(settings, {})), settings)).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  test("transitionSettings reaches a fixpoint: its stored form needs no repair", () => {
    fc.assert(
      fc.property(rawSettingsArb, fc.option(patchArb, { nil: undefined }), (raw, patch) => {
        const first = transitionSettings(raw, minter(), patch);
        const second = transitionSettings(first.stored, () => "never", undefined);
        expect(second.changed).toBe(false);
        expect(sameSettings(second.settings, first.settings)).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  test("a patch can never choose the Mirror config id", () => {
    fc.assert(
      fc.property(rawSettingsArb, patchArb, (raw, patch) => {
        const forgedId = { mirrorConfigId: "forged" };
        const forged: SettingsPatch = { ...patch, ...forgedId };
        expect(transitionSettings(raw, minter(), forged).settings.mirrorConfigId).not.toBe(
          "forged",
        );
      }),
    );
  });

  test("a configured Mirror always carries an id, and an unconfigured one never does", () => {
    fc.assert(
      fc.property(rawSettingsArb, fc.option(patchArb, { nil: undefined }), (raw, patch) => {
        const { settings } = transitionSettings(raw, minter(), patch);
        const configured = Boolean(settings.convexUrl && settings.convexDeviceKey);
        expect(settings.mirrorConfigId !== undefined).toBe(configured);
      }),
      { numRuns: 400 },
    );
  });

  test("a patch sent over the JSON wire has the same effect as the local patch", () => {
    fc.assert(
      fc.property(rawSettingsArb, patchArb, (raw, patch) => {
        const wire = overTheWire(patch);
        const local = transitionSettings(raw, () => "m", patch).settings;
        expect(sameSettings(transitionSettings(raw, () => "m", wire).settings, local)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  test("undefined leaves a required field unchanged on both paths", () => {
    const raw = { backend: "dom", surfaces: { pill: false, palette: true } };
    const patch: SettingsPatch = { backend: undefined, surfaces: { pill: undefined } };
    const wire = overTheWire(patch);
    for (const sent of [patch, wire]) {
      const { settings } = transitionSettings(raw, () => "m", sent);
      expect(settings.backend).toBe("dom");
      expect(settings.surfaces.pill).toBe(false);
    }
  });

  test("undefined clears a clearable field on both paths", () => {
    const raw = { defaultFolderId: "fld_a" };
    const patch: SettingsPatch = { defaultFolderId: undefined };
    const wire = overTheWire(patch);
    for (const sent of [patch, wire]) {
      expect(transitionSettings(raw, () => "m", sent).settings.defaultFolderId).toBeUndefined();
    }
  });
});
