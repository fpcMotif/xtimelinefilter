import { afterEach, describe, expect, it } from "bun:test";

import * as fc from "fast-check";

import { installSelectTap, type SelectTapDeps } from "@/content/select-tap";
import { SYNTHETIC_EVENT_FLAG } from "@/content/selectors";
import { createSelectionStore, type TweetAuthor } from "@/core/selection-store";

const OPTIONAL_FIELDS = ["userId", "displayName", "avatarUrl", "tweetId"] as const;
type OptionalField = (typeof OPTIONAL_FIELDS)[number];

interface SelectionFace {
  add: (author: TweetAuthor) => void;
  remove: (screenName: string) => void;
  toggle: (author: TweetAuthor) => void;
  clear: () => void;
  list: () => TweetAuthor[];
}

type Step =
  | { kind: "add" | "toggle"; author: TweetAuthor }
  | { kind: "remove"; screenName: string }
  | { kind: "clear" };

const screenName = fc
  .tuple(fc.constantFrom("jack", "alice", "bob"), fc.boolean())
  .map(([name, upper]) => (upper ? name.toUpperCase() : name));

const fieldValue = fc.oneof(
  fc.constant<"absent">("absent"),
  fc.constant(undefined),
  fc.string({ minLength: 1, maxLength: 4 }),
);

const author: fc.Arbitrary<TweetAuthor> = fc
  .tuple(screenName, fc.tuple(fieldValue, fieldValue, fieldValue, fieldValue))
  .map(([name, values]) => {
    const built: TweetAuthor = { screenName: name };
    for (const [index, field] of OPTIONAL_FIELDS.entries()) {
      const value = values[index];
      if (value !== "absent") built[field] = value;
    }
    return built;
  });

const step: fc.Arbitrary<Step> = fc.oneof(
  author.map((value) => ({ kind: "add" as const, author: value })),
  author.map((value) => ({ kind: "toggle" as const, author: value })),
  screenName.map((name) => ({ kind: "remove" as const, screenName: name })),
  fc.constant({ kind: "clear" as const }),
);

interface Expected {
  screenName: string;
  fields: Partial<Record<OptionalField, string>>;
}

const fieldsOf = (value: TweetAuthor): Partial<Record<OptionalField, string>> => {
  const fields: Partial<Record<OptionalField, string>> = {};
  for (const field of OPTIONAL_FIELDS) {
    const known = value[field];
    if (known !== undefined) fields[field] = known;
  }
  return fields;
};

function mergeProperty(open: () => SelectionFace) {
  return fc.property(fc.array(step, { minLength: 1, maxLength: 20 }), (plan) => {
    const store = open();
    const model = new Map<string, Expected>();
    for (const next of plan) {
      if (next.kind === "clear") {
        store.clear();
        model.clear();
        continue;
      }
      if (next.kind === "remove") {
        store.remove(next.screenName);
        model.delete(next.screenName.toLowerCase());
        continue;
      }
      const key = next.author.screenName.toLowerCase();
      const known = model.get(key);
      if (next.kind === "toggle") {
        store.toggle(next.author);
        if (known) model.delete(key);
        else model.set(key, { screenName: next.author.screenName, fields: fieldsOf(next.author) });
        continue;
      }
      store.add(next.author);
      model.set(
        key,
        known
          ? { screenName: known.screenName, fields: { ...fieldsOf(next.author), ...known.fields } }
          : { screenName: next.author.screenName, fields: fieldsOf(next.author) },
      );
    }

    const actual = new Map(
      store
        .list()
        .map((value) => [
          value.screenName.toLowerCase(),
          { screenName: value.screenName, fields: fieldsOf(value) },
        ]),
    );
    expect(actual).toEqual(model);
  });
}

function preFixSelection(): SelectionFace {
  const selected = new Map<string, TweetAuthor>();
  return {
    add(value) {
      const key = value.screenName.toLowerCase();
      const prev = selected.get(key);
      selected.set(key, prev ? { ...value, ...prev } : value);
    },
    remove: (name) => selected.delete(name.toLowerCase()),
    toggle(value) {
      const key = value.screenName.toLowerCase();
      if (selected.has(key)) selected.delete(key);
      else selected.set(key, value);
    },
    clear: () => selected.clear(),
    list: () => [...selected.values()],
  };
}

interface Tap {
  trusted: boolean;
  synthetic: boolean;
  button: number;
  active: boolean;
  resolves: boolean;
  toggles: boolean;
}

const tap: fc.Arbitrary<Tap> = fc.record({
  trusted: fc.boolean(),
  synthetic: fc.boolean(),
  button: fc.constantFrom(0, 0, 1, 2),
  active: fc.boolean(),
  resolves: fc.boolean(),
  toggles: fc.boolean(),
});

function trustedTapProperty(install: (deps: SelectTapDeps) => () => void) {
  return fc.property(tap, (click) => {
    const article = document.createElement("article");
    document.body.appendChild(article);
    let toggled = 0;
    const dispose = install({
      isActive: () => click.active,
      resolveTarget: () => (click.resolves ? article : null),
      onToggle: () => {
        toggled += 1;
        return click.toggles ? undefined : false;
      },
    });
    try {
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: click.button,
      });
      if (click.trusted) Object.defineProperty(event, "isTrusted", { value: true });
      if (click.synthetic) Object.defineProperty(event, SYNTHETIC_EVENT_FLAG, { value: true });
      article.dispatchEvent(event);

      const userIntent = click.trusted && !click.synthetic && click.button === 0;
      const reachesToggle = userIntent && click.active && click.resolves;
      expect(toggled).toBe(reachesToggle ? 1 : 0);
      expect(event.defaultPrevented).toBe(reachesToggle && click.toggles);
    } finally {
      dispose();
      article.remove();
    }
  });
}

const preFixSelectTap = (deps: SelectTapDeps): (() => void) => {
  const handler = (event: MouseEvent): void => {
    if (!deps.isActive()) return;
    const target = deps.resolveTarget(event.composedPath?.()[0] ?? event.target);
    if (!target) return;
    if (deps.onToggle(target) === false) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  document.addEventListener("click", handler, { capture: true });
  return () => document.removeEventListener("click", handler, true);
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("bug 04bc46e: selection keeps the first-seen author and only obeys user clicks", () => {
  it("re-adding an author keeps its first-seen casing and fills only the fields still unknown", () => {
    fc.assert(mergeProperty(createSelectionStore), { numRuns: 200 });
  });

  it("red proof: the merge property fails against the pre-fix spread that let undefined win", () => {
    expect(() => fc.assert(mergeProperty(preFixSelection), { numRuns: 200 })).toThrow();
  });

  it("only a trusted, unflagged, primary click can toggle selection or suppress the page's click", () => {
    fc.assert(trustedTapProperty(installSelectTap), { numRuns: 200 });
  });

  it("red proof: the tap property fails against the pre-fix handler that took any click", () => {
    expect(() => fc.assert(trustedTapProperty(preFixSelectTap), { numRuns: 200 })).toThrow();
  });
});
