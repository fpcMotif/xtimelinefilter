# Plan 011: Moving the List Picker highlight does not rebuild every row

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/core/picker-controller.ts tests/core/picker-controller.test.ts`
> and `git status --short` for the same paths. If either shows a change,
> compare the "Current state" excerpts with the live code. A mismatch is a
> STOP condition.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: MED
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

The List Picker shows the user's X Lists and lets them move a highlight with
the arrow keys. The picker's whole view is one computed value. It depends on
the highlighted row key, so each arrow key press rebuilds every row for every
account: new row objects, two frozen objects, and three object copies per
List, plus two new Maps. A user with several hundred Lists across accounts
pays that on every key press. After this plan, an arrow key press reuses the
built rows and recomputes only the highlight index.

## Current state

`src/core/picker-controller.ts` — the picker's state and view.

The computed starts at line 178 and ends at line 309:

```ts
// src/core/picker-controller.ts:178-180
  const view = computed<PickerView>(() => {
    const owner = activeOwner.value;
    const active = activeCatalog.value;
```

Lines 181-272 build `ordered`, `visible`, `groups`, and `projectedTargets`
from the signals `activeOwner`, `activeCatalog`, `mirrorCatalog`, `scope`,
`mirrorMemberships`, `query`, `xMemberships`, and `recents`. They do not read
`activeRowKey`.

The only reads of `activeRowKey` are here:

```ts
// src/core/picker-controller.ts:274-309
    const flat = groups.flatMap((group) => group.rows);
    // Each row is projected only after its target is recorded above.
    choiceTargets = new Map(flat.map((row) => [row.key, projectedTargets.get(row.key)!]));
    const requestedIndex = activeRowKey.value
      ? flat.findIndex((row) => row.key === activeRowKey.value)
      : 0;
    const activeIndex = clamp(requestedIndex < 0 ? 0 : requestedIndex, flat.length);
    const visibleStatus =
      status.value === "ready" && flat.length === 0 && q === "" ? "empty" : status.value;
    return {
      authors: selectedAuthors.value,
      status: visibleStatus,
      errorKind: errorKind.value,
      query: query.value,
      owners: ordered
        .filter(...)
        .map(...),
      scope: selectedScope,
      groups,
      flat,
      activeIndex,
      active: flat[activeIndex] ?? null,
      noMatch: visibleStatus === "ready" && q !== "" && flat.length === 0,
    };
  });
```

The arrow key handler only sets the key:

```ts
// src/core/picker-controller.ts:483-488
      if (intent.type === "move") {
        const { flat, activeIndex } = view.value;
        const delta = intent.direction === "down" ? 1 : -1;
        activeRowKey.value = flat[clamp(activeIndex + delta, flat.length)]?.key ?? null;
        return null;
      }
```

`choiceTargets` is a variable outside the computed. The computed assigns it as
a side effect. Code that chooses a row reads `choiceTargets` after it reads
`view.value`. That order must stay valid.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. Move the comment at line 275 together
  with the line it describes. A hook named `doc-lock` blocks other comment
  edits and Markdown edits. If it blocks your `plans/README.md` edit, report
  the status in your final message instead.
- Signals come from `@preact/signals-core`.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run tests/core/picker-controller.test.ts tests/core/picker-controller.catalog.test.ts` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope**:

- `src/core/picker-controller.ts` (the `view` computed only)
- `tests/core/picker-controller.test.ts`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/ui/ListPicker.tsx` — rendering does not change in this plan.
- `src/core/folder-picker-controller.ts`.
- The shape of `PickerView`. Every field keeps its name, type, and meaning.
- The row projection logic in lines 200-272. Move it. Do not rewrite it.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(picker): keep projected rows across highlight moves`.

## Steps

### Step 1: Write the failing test

In `tests/core/picker-controller.test.ts`, reuse the setup of an existing test
that opens the picker with at least 3 Lists and reaches status `"ready"`.

Add a test, "keeps row objects across a highlight move":

1. Open the picker and wait for `picker.view.value.status` to be `"ready"`.
2. `const before = picker.view.value;`
3. `picker.act({ type: "move", direction: "down" });`
4. `const after = picker.view.value;`
5. Expect `after.activeIndex` to be `before.activeIndex + 1`.
6. Expect `after.flat[0]` to be the same object as `before.flat[0]` (`toBe`).
7. Expect `after.groups` to be the same object as `before.groups` (`toBe`).

**Verify**: `bunx vitest run tests/core/picker-controller.test.ts` → the new
test fails at step 6 with an object identity mismatch.

### Step 2: Split the computed in two

In `src/core/picker-controller.ts`:

1. Rename the existing computed to `projection`. Give it the type
   `Omit<PickerView, "activeIndex" | "active">`.
2. In `projection`, delete the three statements that compute `requestedIndex`
   and `activeIndex`, and delete the `activeIndex` and `active` fields from
   the returned object. Keep everything else, including the `choiceTargets`
   assignment and its comment.
3. Add a new computed directly below it:

```ts
  const view = computed<PickerView>(() => {
    const projected = projection.value;
    const key = activeRowKey.value;
    const requestedIndex = key ? projected.flat.findIndex((row) => row.key === key) : 0;
    const activeIndex = clamp(requestedIndex < 0 ? 0 : requestedIndex, projected.flat.length);
    return {
      ...projected,
      activeIndex,
      active: projected.flat[activeIndex] ?? null,
    };
  });
```

4. Confirm that `projection` contains no read of `activeRowKey`:
   `rg -n "activeRowKey" src/core/picker-controller.ts`. Every match must be
   outside the `projection` body.

Because `view` reads `projection.value`, reading `view.value` still runs the
`choiceTargets` assignment whenever the projection is stale.

**Verify**: `bunx vitest run tests/core/picker-controller.test.ts tests/core/picker-controller.catalog.test.ts`
→ all pass.

### Step 3: Run the full gates

**Verify**: `bun run typecheck`, `bun run lint`, `bun run format:check`, and
`bun run test` → all exit 0.

## Test plan

The test from step 1. The two existing picker controller test files are the
safety net for the Owner guard and the choice target rules. They must pass
without edits.

## Done criteria

- [ ] `rg -n "const projection = computed" src/core/picker-controller.ts` returns 1 match
- [ ] No existing assertion in the picker controller tests was edited
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- Lines 181-272 read `activeRowKey` in the live code.
- Any code reads `choiceTargets` without reading `view.value` first in the
  same call. Search with `rg -n "choiceTargets" src/core/picker-controller.ts`
  and check each read site.
- An existing picker controller test fails after step 2 and two fix attempts
  do not resolve it.

## Maintenance notes

- A query change still rebuilds every row, because `projection` depends on
  `query`. Splitting row construction from fuzzy ranking is a further step.
- Row objects are now stable across a highlight move. That makes it possible
  to memoise the `Row` component in `src/ui/ListPicker.tsx:586`, so that one
  arrow key press re-renders two rows and not all of them. That change is
  deferred because another session is editing `src/ui`.
- A reviewer should check that `view` adds nothing except `activeIndex` and
  `active`.
