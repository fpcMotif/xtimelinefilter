# Plan 003: The filter reclassifies the timeline once per real change

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/core/filter-store.ts src/content/route.ts src/content/main.tsx tests/core/filter-store.test.ts tests/content/route.test.ts`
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

Lasso's Filter hides tweets on x.com. A "reclassify pass" reads the DOM of
every mounted tweet cell and decides hide or show. Two things trigger more
passes than needed. First, one filter click assigns the store's `state` signal
up to three times with equal content: the optimistic value, the worker's
reply, and the storage echo. Each assignment is a new object, so each one runs
a full pass. Second, every `history.pushState` and `replaceState` on x.com
runs a pass, even when the path did not change. After this plan, an equal
state keeps the same object, and a pass runs on navigation only when the path
changes.

## Current state

- `src/content/filter-applier.ts:176-181` — the effect that runs the pass. It
  re-runs whenever `store.state` gets a new object. Do not change this file.

```ts
  const disposeEffect = effect(() => {
    const state = store.state.value;
    void store.revealed.value;
    compactFlagHost?.toggleAttribute(COMPACT, state.compactHidden);
    reapplyAll();
  });
```

- `src/core/filter-store.ts` — the store. The three assignment sites:

```ts
// src/core/filter-store.ts:119-123
  const adopt = (next: FilterState): void => {
    if (selectionChanged(state.value, next)) resumeFiltering();
    confirmed = next;
    state.value = next;
  };
```

```ts
// src/core/filter-store.ts:150-162
  function persistWorker(command: FilterCommand, optimistic: FilterState): void {
    void enqueue(() => requestFilterCommand(command, defaults.myLanguages)).then(
      (authority) => {
        confirmed = authority;
        // A newer local command remains optimistically visible until its own reply.
        if (state.value === optimistic) state.value = authority;
      },
      () => {
        // Public mutators are fail-soft. Only roll back their own still-visible snapshot.
        if (state.value === optimistic) state.value = confirmed;
      },
    );
  }
```

  `adopt` is called from the storage-change listener at line 134:
  `watchStorageKey("sync", KEY, ({ newValue }) => adopt(normalize(newValue)))`.

- `src/content/route.ts:133-161` — the navigation hook. It calls every
  listener on each `pushState`, `replaceState`, and `popstate`:

```ts
// src/content/route.ts:139-148
  for (const name of ["pushState", "replaceState"] as const) {
    const original = history[name];
    history[name] = function patchedHistory(
      this: History,
      ...args: Parameters<History["pushState"]>
    ) {
      const result = original.apply(this, args);
      for (const cb of listeners) cb();
      return result;
    } as History[typeof name];
  }
```

```ts
// src/content/route.ts:155-161
export function onRouteChange(cb: () => void): () => void {
  ensurePatched();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
```

- `src/content/main.tsx:314` — the only caller of `onRouteChange`:
  `own(onRouteChange(() => filter.sync()));`
- `filter.sync()` (`src/content/filter-feature.ts:123-129`) resolves the
  Filter scope from `location.pathname` only, re-renders the Filter surfaces,
  and runs a pass. A change in query string or history state does not change
  its result.
- `FilterState` (`src/core/filter-types.ts:74`) is plain JSON data: booleans,
  string arrays, and plain objects.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A hook named `doc-lock` blocks comment and
  Markdown edits. If it blocks your `plans/README.md` edit, report the status
  in your final message instead.
- Imports from `src/` use the `@/` alias.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run tests/core/filter-store.test.ts tests/content/route.test.ts` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope**:

- `src/core/filter-store.ts`
- `src/content/route.ts`
- `src/content/main.tsx` (line 17 import and line 314 only)
- `tests/core/filter-store.test.ts`
- `tests/content/route.test.ts`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/content/filter-applier.ts` and `src/content/filter-feature.ts`.
- `src/background/**` — the worker and the storage fanout stay as they are.
- `src/core/filter-domain.ts` — do not change `selectionChanged`.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(filter): skip reclassify for equal state and same-path navigation`.

## Steps

### Step 1: Write the failing store tests

In `tests/core/filter-store.test.ts`, add two tests. Model the worker setup on
the existing test `"keeps the public API synchronous while sending ordered worker commands"`
(line 13) and the storage event setup on
`"accepts a verified background storage event when worker-backed"` (line 176).

1. **Equal worker reply keeps the object.** Create a worker-backed store. Make
   the fake worker reply to a command with a deep copy of the state that the
   store shows after the optimistic update (for example
   `structuredClone(store.state.value)` captured right after `store.cycle(...)`).
   Capture `const optimistic = store.state.value` after the command. Await the
   reply. Expect `store.state.value` to be the same object as `optimistic`
   (`toBe`).
2. **Equal storage echo keeps the object.** With a worker-backed store,
   deliver a storage-changed message whose `newValue` is a deep copy of the
   current state. Expect `store.state.value` to be the same object as before.

**Verify**: `bunx vitest run tests/core/filter-store.test.ts` → the 2 new
tests fail with an object identity mismatch.

### Step 2: Keep the current object when the next state is equal

In `src/core/filter-store.ts`:

1. Add a module-level helper above `createFilterStore`:

```ts
const sameFilterState = (a: FilterState, b: FilterState): boolean =>
  a === b || JSON.stringify(a) === JSON.stringify(b);
```

2. In `adopt`, replace `state.value = next;` with
   `if (!sameFilterState(state.value, next)) state.value = next;`.
   Keep the two lines above it unchanged.
3. In `persistWorker`, in the success branch, replace
   `if (state.value === optimistic) state.value = authority;` with
   `if (state.value === optimistic && !sameFilterState(optimistic, authority)) state.value = authority;`.
   Keep `confirmed = authority;` and the existing comment.

A false "not equal" (for example a different key order) only costs one extra
pass. A false "equal" cannot happen, because equal JSON text means equal data.

**Verify**: `bunx vitest run tests/core/filter-store.test.ts` → all pass.

### Step 3: Write the failing route test

In `tests/content/route.test.ts`, add a `describe("onPathChange", ...)` block.
Import `onPathChange` from `@/content/route`.

1. Subscribe a `vi.fn()` with `onPathChange`.
2. `history.replaceState({}, "", location.pathname + "?x=1")`. Expect 0 calls.
3. `history.pushState({ a: 1 }, "", location.pathname)`. Expect 0 calls.
4. `history.pushState({}, "", "/plan-003-other")`. Expect 1 call.
5. Call the unsubscribe function, then `history.pushState({}, "", "/plan-003-third")`.
   Expect the count to stay 1.
6. Restore the original path in a `finally` block so other tests are not affected.

**Verify**: `bunx vitest run tests/content/route.test.ts` → the new test fails
because `onPathChange` is not exported.

### Step 4: Add `onPathChange` and use it

1. In `src/content/route.ts`, add below `onRouteChange`:

```ts
export function onPathChange(cb: () => void): () => void {
  let lastPath = location.pathname;
  return onRouteChange(() => {
    const path = location.pathname;
    if (path === lastPath) return;
    lastPath = path;
    cb();
  });
}
```

2. In `src/content/main.tsx`, change line 314 to
   `own(onPathChange(() => filter.sync()));` and replace `onRouteChange` with
   `onPathChange` in the import at line 17.

**Verify**: `bunx vitest run tests/content/route.test.ts tests/content/main.test.tsx`
→ all pass.

### Step 5: Run the full gates

**Verify**: `bun run typecheck`, `bun run lint`, `bun run format:check`, and
`bun run test` → all exit 0.

## Test plan

The 2 store tests from step 1 and the route test from step 3.

## Done criteria

- [ ] `rg -n "onRouteChange" src/content/main.tsx` returns no matches
- [ ] `rg -n "sameFilterState" src/core/filter-store.ts` returns 3 matches
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- An existing test in `tests/core/filter-store.test.ts` fails after step 2 and
  asserts that an equal state must produce a new object.
- `tests/content/main.test.tsx` asserts that `filter.sync` runs on a
  same-path `replaceState`.
- A step's verification fails twice.

## Maintenance notes

- If the Filter scope ever depends on the query string, `onPathChange` must
  compare `pathname + search`.
- `onRouteChange` stays exported and tested. It now has no production caller
  other than `onPathChange`.
- Deferred: the compact-mode toggle still runs a full pass through the effect
  in `filter-applier.ts`, although CSS alone applies it. It is a rare click.
