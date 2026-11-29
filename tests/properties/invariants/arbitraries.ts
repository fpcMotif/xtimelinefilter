import * as fc from "fast-check";

import { CRITERIA, LINK_DEST_LABELS } from "@/core/filter-criteria";
import { defaultFilterState, normalizeFilterState } from "@/core/filter-domain";
import type {
  Facets,
  FilterMode,
  FilterPreset,
  FilterState,
  LinkDest,
  LinkRule,
} from "@/core/filter-types";

export const CRITERION_IDS = CRITERIA.map((criterion) => criterion.id);
export const LINK_DESTS = Object.keys(LINK_DEST_LABELS) as LinkDest[];
export const MODES: readonly FilterMode[] = ["off", "only", "hide"];

export const DEFAULTS = defaultFilterState(["en"]);

const activeMode = fc.constantFrom<FilterMode>("only", "hide");
const languagePool = ["en", "ja", "fr", "de"] as const;
const hostPool = [
  "arxiv.org",
  "news.ycombinator.com",
  "old.reddit.com",
  "youtu.be",
  "github.com",
  "example.com",
  "blog.example.com",
  "ARXIV.ORG",
  "https://www.youtube.com/watch?v=1",
  "",
] as const;

export const criteriaArb = fc.dictionary(fc.constantFrom(...CRITERION_IDS), activeMode, {
  maxKeys: 6,
});

export const linkRuleArb: fc.Arbitrary<LinkRule> = fc.record({
  host: fc.constantFrom("arxiv.org", "example.com", "reddit.com", "blog.example.com", "com", ""),
  dest: fc.constantFrom(...LINK_DESTS),
});

export const myLanguagesArb = fc.uniqueArray(fc.constantFrom(...languagePool), { maxLength: 3 });

export const presetIdArb = fc.constantFrom("p1", "p2", "p3");

export const presetArb: fc.Arbitrary<FilterPreset> = fc
  .record({
    id: presetIdArb,
    name: fc.string({ maxLength: 4 }),
    criteria: criteriaArb,
    onlyMyLanguages: fc.boolean(),
    myLanguages: fc.option(myLanguagesArb, { nil: undefined }),
  })
  .map(({ myLanguages, ...rest }) => (myLanguages === undefined ? rest : { ...rest, myLanguages }));

export const scopeKeyArb = fc.constantFrom(
  "home",
  "list:1",
  "list:22",
  "profile:jack",
  "profile:a_b",
);

export const rawStateArb = fc.record({
  enabled: fc.boolean(),
  criteria: criteriaArb,
  onlyMyLanguages: fc.boolean(),
  myLanguages: myLanguagesArb,
  linkRules: fc.array(linkRuleArb, { maxLength: 3 }),
  presets: fc.array(presetArb, { maxLength: 3 }),
  compactHidden: fc.boolean(),
  scopeBindings: fc.dictionary(scopeKeyArb, presetIdArb, { maxKeys: 3 }),
});

export const stateArb: fc.Arbitrary<FilterState> = rawStateArb.map((raw) =>
  normalizeFilterState(raw, DEFAULTS),
);

export const uniquePresetStateArb: fc.Arbitrary<FilterState> = rawStateArb.map((raw) => {
  const seen = new Set<string>();
  const presets = raw.presets.filter((preset) => !seen.has(preset.id) && seen.add(preset.id));
  return normalizeFilterState({ ...raw, presets }, DEFAULTS);
});

export const facetsArb: fc.Arbitrary<Facets> = fc.record({
  hasText: fc.boolean(),
  hasPhoto: fc.boolean(),
  hasVideo: fc.boolean(),
  hasQuote: fc.boolean(),
  hasLink: fc.boolean(),
  linkHosts: fc.array(fc.constantFrom(...hostPool), { maxLength: 3 }),
  role: fc.constantFrom<"repost" | null>("repost", null),
  lang: fc.constantFrom("en", "EN", "en-US", "ja", "fr-CA", "und", "zxx", "qme", null),
  liked: fc.boolean(),
});

export const commandArb = fc.oneof(
  fc.record({ type: fc.constant("cycle" as const), id: fc.constantFrom(...CRITERION_IDS) }),
  fc.record({
    type: fc.constant("set-mode" as const),
    id: fc.constantFrom(...CRITERION_IDS),
    mode: fc.constantFrom(...MODES),
  }),
  fc.record({ type: fc.constant("set-only-my-languages" as const), on: fc.boolean() }),
  fc.record({
    type: fc.constant("set-my-languages" as const),
    languages: fc.array(fc.constantFrom("en", "EN-us", "ja-JP", " fr ", "", "-x"), {
      maxLength: 4,
    }),
  }),
  fc.record({
    type: fc.constant("set-link-rules" as const),
    rules: fc.array(linkRuleArb, { maxLength: 3 }),
  }),
  fc.record({ type: fc.constant("set-enabled" as const), on: fc.boolean() }),
  fc.record({ type: fc.constant("set-compact-hidden" as const), on: fc.boolean() }),
  fc.record({
    type: fc.constant("save-preset" as const),
    id: presetIdArb,
    name: fc.string({ maxLength: 4 }),
  }),
  fc.record({ type: fc.constant("apply-preset" as const), id: presetIdArb }),
  fc.record({
    type: fc.constant("rename-preset" as const),
    id: presetIdArb,
    name: fc.string({ maxLength: 4 }),
  }),
  fc.record({ type: fc.constant("delete-preset" as const), id: presetIdArb }),
  fc.record({ type: fc.constant("bind-scope" as const), key: scopeKeyArb, presetId: presetIdArb }),
  fc.record({ type: fc.constant("unbind-scope" as const), key: scopeKeyArb }),
  rawStateArb.map((state) => ({ type: "restore" as const, state })),
);
