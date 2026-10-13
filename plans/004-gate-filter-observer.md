# Plan 004: The Filter's page observer does no work while the Filter is inactive

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/content/filter-applier.ts tests/content/filter-applier.test.ts`
> and `git status --short` for the same paths. If either shows a change,
> compare the "Current state" excerpts with the live code. A mismatch is a
> STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

Lasso's Filter watches all of `document.body` on x.com with a
`MutationObserver`. For every element that X adds anywhere on the page, the
callback runs four selector calls and up to two `closest` calls. It does this
on every route and when the Filter has no criteria set, which is the default
state. In those cases the result is always "show the post", so the work is
wasted on the busiest code path of the page. After this plan, the callback
returns at once while the Filter cannot hide anything.

## Current state

`src/content/filter-applier.ts` — applies the Filter to the live timeline.

```ts
// src/content/filter-applier.ts:114-121
  function classify(article: Element): void {
    try {
      const cell = article.closest(Selectors.CELL);
      if (!cell) return;
      if (!inScope() || !store.state.value.enabled || store.revealed.value) {
        restore(cell);
        return;
      }
```

```ts
// src/content/filter-applier.ts:132-139
      const state = store.state.value;
      // Fast path: zero armed criteria (and no language gate) ⇒ decide() is
      // provably "show" for every post — skip the per-cell facet DOM reads, which
      // otherwise run for every scanned tweet while the filter idles enabled.
      if (activeCriteriaCount(state) === 0) {
        restore(cell);
        return;
      }
```

```ts
// src/content/filter-applier.ts:197-219
  const hydrationObserver = new MutationObserver((mutations) => {
    const touched = new Set<Element>();
    for (const m of mutations) {
      if (m.type === "attributes") {
        const article = (m.target as Element).closest(Selectors.TWEET);
        if (article) touched.add(article);
        continue;
      }
      for (const node of m.addedNodes) {
        if (!(node instanceof Element)) continue;
        const player = node.matches(FacetSelectors.VIDEO)
          ? node
          : node.querySelector(FacetSelectors.VIDEO);
        const article = player?.closest(Selectors.TWEET);
        if (article) touched.add(article);
        // Node-replacement form of a like/bookmark toggle.
        const acted = node.matches(ENGAGEMENT_SEL) ? node : node.querySelector(ENGAGEMENT_SEL);
        const actedArticle = acted?.closest(Selectors.TWEET);
        if (actedArticle) touched.add(actedArticle);
      }
    }
    for (const article of touched) classify(article);
  });
```

Why the gate is safe:

- When the Filter becomes active, a full pass runs. The effect at lines
  176-181 runs `reapplyAll()` whenever `store.state` or `store.revealed`
  changes. A route change into scope runs `reapplyAll()` through
  `filter.sync()` in `src/content/filter-feature.ts:123-129`.
- While the Filter is inactive, `classify` only calls `restore(cell)`, and no
  cell is collapsed, so skipping it changes nothing.
- `activeCriteriaCount` is already imported from `@/core/filter-projection`.
  It counts armed criteria and the language gate.

Decision that this plan must respect (ADR-0010, `docs/adr/0010-filter-hides-cells-via-reversible-stub.md`):
"Fail open. A post whose Facets can't be read, or any throw in the applier,
is shown." The gate only ever skips work, so it cannot hide a post.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A hook named `doc-lock` blocks comment and
  Markdown edits. If it blocks your `plans/README.md` edit, report the status
  in your final message instead.
- Signals come from `@preact/signals-core`. Read a signal without subscribing
  with `.peek()`.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run tests/content/filter-applier.test.ts tests/content/filter-feature.test.ts` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope**:

- `src/content/filter-applier.ts` (the `hydrationObserver` callback only)
- `tests/content/filter-applier.test.ts`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/content/tweet-scanner.ts` — the second page observer. Merging the two
  observers was considered and rejected for this plan: it risks the video and
  like reclassify paths for a smaller gain.
- `classify`, `collapse`, `restore`, and the store effect in the same file.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(filter): skip hydration observer work while the filter is inactive`.

## Steps

### Step 1: Write the failing test

In `tests/content/filter-applier.test.ts`, read the existing tests that cover
video hydration (search the file for `VIDEO` or `hydrat`). Reuse their
fixture: a root element that holds a cell, an article, and a store.

Add one test, "does no selector work for added nodes while no criteria are armed":

1. Build the applier with a store in its default state (enabled, zero
   criteria) and `inScope: () => true`.
2. Create `const spy = vi.spyOn(Element.prototype, "querySelector")`.
3. Append a `<div><span></span></div>` inside the article.
4. Wait for the observer the same way the existing hydration tests wait.
5. Expect `spy` not to have been called with `FacetSelectors.VIDEO`
   (import `FacetSelectors` from `@/content/selectors`).
6. Restore the spy in `finally`.

**Verify**: `bunx vitest run tests/content/filter-applier.test.ts` → the new
test fails, because `querySelector(FacetSelectors.VIDEO)` is called.

### Step 2: Gate the callback

In `src/content/filter-applier.ts`, add these lines as the first statements of
the `hydrationObserver` callback, before `const touched = ...`:

```ts
    const state = store.state.peek();
    if (
      !inScope() ||
      !state.enabled ||
      store.revealed.peek() ||
      activeCriteriaCount(state) === 0
    )
      return;
```

Let `bun run format` settle the layout.

**Verify**: `bunx vitest run tests/content/filter-applier.test.ts tests/content/filter-feature.test.ts`
→ all pass, including every existing hydration and like-flip test.

### Step 3: Run the full gates

**Verify**: `bun run typecheck`, `bun run lint`, `bun run format:check`, and
`bun run test` → all exit 0.

## Test plan

- New: the test from step 1.
- Existing: the hydration tests and the "hide: liked" tests in
  `tests/content/filter-applier.test.ts` must stay green. They prove that the
  gate does not block an active Filter.

## Done criteria

- [ ] `rg -n "store.state.peek\(\)" src/content/filter-applier.ts` returns 1 match
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- An existing test expects the observer to restore a cell while the Filter is
  disabled or has zero criteria.
- `store.state` or `store.revealed` has no `.peek()` method in the test fakes
  and adding it needs a change outside the in-scope files.
- A step's verification fails twice.

## Maintenance notes

- If a future change lets a cell stay collapsed while the Filter is inactive,
  this gate must be revisited, because the observer no longer restores cells
  in that state.
- The observer still watches all of `document.body`. Narrowing it to the
  primary column needs a rebind on each route change and a live check on
  x.com. That work is deferred.
