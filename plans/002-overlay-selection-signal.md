# Plan 002: A selection change re-renders only the tweet overlay whose state changed

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/core/selection-store.ts src/content/app.tsx tests/core/selection-store.test.ts tests/content/app.test.tsx`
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

Lasso mounts one small Preact tree per visible tweet on x.com (20 to 40 at a
time). Each tree subscribes to the global selection count. When the user
selects or deselects one author, the count changes and every overlay
re-renders, although only one overlay looks different. In select mode this
cost repeats on every click. After this plan, each overlay subscribes to a
boolean for its own author, so only the overlays whose boolean flips re-render.

## Current state

- `src/core/selection-store.ts` — the selection store. It holds
  `selected: Signal<ReadonlyMap<string, TweetAuthor>>`, keyed by lower-cased
  screen name.

```ts
// src/core/selection-store.ts:15-27
export interface SelectionStore {
  readonly count: ReadonlySignal<number>;
  readonly selectMode: ReadonlySignal<boolean>;
  isSelected(screenName: string): boolean;
  add(author: TweetAuthor): void;
  remove(screenName: string): void;
  toggle(author: TweetAuthor): void;
  clear(): void;
  setSelectMode(on: boolean): void;
  list(): TweetAuthor[];
}

const keyOf = (screenName: string): string => screenName.toLowerCase();
```

```ts
// src/core/selection-store.ts:42-56
export function createSelectionStore(): SelectionStore {
  const selected = signal<ReadonlyMap<string, TweetAuthor>>(new Map());
  const selectMode = signal(false);
  const count = computed(() => selected.value.size);
  ...
  return {
    count,
    selectMode,
    isSelected: (screenName) => selected.value.has(keyOf(screenName)),
```

- `src/content/app.tsx:51-90` — `OverlayBinding`, the per-tweet component:

```tsx
// src/content/app.tsx:58-61
}: OverlayBindingProps) {
  useSignalValue(selection.count);
  const isHovered = useSignalValue(hovered);
  const selectMode = useSignalValue(selection.selectMode);
```

```tsx
// src/content/app.tsx:79-83
  return (
    <TweetOverlay
      screenName={author.screenName}
      selected={selection.isSelected(author.screenName)}
      visible={isHovered || selectMode || focused}
```

- `src/ui/use-signal-value.ts` — `useSignalValue(sig)` returns `sig.value` and
  re-renders when the signal notifies. A `computed` from
  `@preact/signals-core` notifies only when its value changes.
- The `App` component in the same file also calls
  `useSignalValue(selection.count)` at line 118. That use is correct. Leave it.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A hook named `doc-lock` blocks comment and
  Markdown edits. If it blocks your `plans/README.md` edit, report the status
  in your final message instead.
- Signals come from `@preact/signals-core`, never from `@preact/signals`.
- Imports from `src/` use the `@/` alias.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run tests/core/selection-store.test.ts tests/content/app.test.tsx` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope**:

- `src/core/selection-store.ts`
- `src/content/app.tsx` (the `OverlayBinding` function only)
- `tests/core/selection-store.test.ts`
- `tests/content/app.test.tsx`
- Any test file that builds a hand-written `SelectionStore` object and fails
  typecheck after step 2. Add the new method there and nothing else.
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/content/tweet-overlay-mount.tsx` — it has a per-tweet
  `getComputedStyle` read. That read is a separate, deferred finding.
- `src/ui/TweetOverlay.tsx` — another session is editing it.
- The `App` component's own `selection.count` subscription.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(content): subscribe overlays to their own selection state`.

## Steps

### Step 1: Write the failing tests

1. In `tests/core/selection-store.test.ts`, add a test:
   - Create a store. Read `const alice = store.selectedSignal("Alice")`.
   - Subscribe with `alice.subscribe(spy)`. The spy fires once at subscribe.
   - `store.toggle({ screenName: "bob" })`. Expect the spy call count to stay 1.
   - `store.toggle({ screenName: "alice" })`. Expect `alice.value` to be `true`
     and the spy call count to be 2. This also proves the key is
     case-insensitive.
2. In `tests/content/app.test.tsx`, add a test for `OverlayBinding`. Read the
   existing `OverlayBinding` tests in that file first and reuse their setup.
   - Render `OverlayBinding` for author `alice` with a real
     `createSelectionStore()`.
   - Count renders of the overlay. Use the technique the file already uses for
     observing `TweetOverlay`. If it has none, use
     `vi.mock("@/ui/TweetOverlay", ...)` with a stub component that increments
     a counter and renders `null`.
   - Record the counter. Call `selection.toggle({ screenName: "bob" })`. Flush
     effects with the file's existing helper (for example `await waitFor` or
     `act`). Expect the counter to be unchanged.
   - Call `selection.toggle({ screenName: "alice" })`. Expect the stub's last
     props to have `selected: true`.

**Verify**: `bunx vitest run tests/core/selection-store.test.ts tests/content/app.test.tsx`
→ the store test fails because `selectedSignal` does not exist. The
`OverlayBinding` test fails because the counter increases on Bob's toggle.

### Step 2: Add `selectedSignal` to the store

In `src/core/selection-store.ts`:

1. Add to the `SelectionStore` interface:
   `selectedSignal(screenName: string): ReadonlySignal<boolean>;`
2. Add to the returned object:

```ts
    selectedSignal: (screenName) => {
      const key = keyOf(screenName);
      return computed(() => selected.value.has(key));
    },
```

**Verify**: `bunx vitest run tests/core/selection-store.test.ts` → all pass.

### Step 3: Subscribe `OverlayBinding` to its own signal

In `src/content/app.tsx`, in `OverlayBinding` only:

1. Add `useMemo` to the existing `preact/hooks` import.
2. Replace the line `useSignalValue(selection.count);` with:

```tsx
  const selectedSignal = useMemo(
    () => selection.selectedSignal(author.screenName),
    [selection, author.screenName],
  );
  const selected = useSignalValue(selectedSignal);
```

3. Replace `selected={selection.isSelected(author.screenName)}` with
   `selected={selected}`.

**Verify**: `bunx vitest run tests/content/app.test.tsx` → all pass.

### Step 4: Run the full gates

`bun run typecheck` may fail in test files that build a `SelectionStore`
object by hand. Add `selectedSignal` to each such object, using a real
`computed` or `signal(false)` from `@preact/signals-core`.

**Verify**: `bun run typecheck`, `bun run lint`, `bun run format:check`, and
`bun run test` → all exit 0.

## Test plan

The two tests in step 1. The store test is modelled on the other tests in
`tests/core/selection-store.test.ts`. The component test is the regression
test for this plan.

## Done criteria

- [ ] `rg -n "useSignalValue\(selection.count\)" src/content/app.tsx` returns exactly 1 match (inside `App`)
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test` exit 0
- [ ] The 2 new tests exist and pass
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- `tests/content/app.test.tsx` has no way to observe overlay renders and
  `vi.mock` of `@/ui/TweetOverlay` breaks other tests in the file.
- More than 5 files need the `selectedSignal` addition in step 4.
- A step's verification fails twice.

## Maintenance notes

- Each call to `selectedSignal` creates a new `computed`. The overlay creates
  one per mount and drops it on unmount. Do not call it in a render loop.
- `isSelected` stays for non-reactive callers such as the controller.
- Deferred: `src/content/tweet-overlay-mount.tsx:40` calls `getComputedStyle`
  once per mounted tweet between DOM writes. A CSS-only replacement would also
  re-position avatars that X positions itself, so it needs a live profile on
  x.com before any change.
