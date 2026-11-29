# Plan 008: Pointer moves inside the current post do no page scan on Threads and Instagram

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/content/social-posts.ts tests/content/social-posts.test.ts`
> and `git status --short` for the same paths. If either shows a change,
> compare the "Current state" excerpts with the live code. A mismatch is a
> STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

Lasso also runs on Threads and Instagram. There it tracks which post is under
the pointer. On every `mousemove` event it rebuilds the list of all posts on
the page. That rebuild queries every post link, walks from each link up to
`body`, and reads layout (`getBoundingClientRect`, `innerText`,
`getComputedStyle`) on the way. A mouse fires 60 to 120 such events per
second. Each event then rewrites an attribute, which makes the next layout
read expensive again. After this plan, a pointer move that stays inside the
post that is already current returns at once.

## Current state

- `src/content/non-x-main.tsx:106-109` — the listener. Do not change it.

```tsx
  const onMouseMove = (event: MouseEvent): void => {
    cursor.observePointer(event.target);
  };
  document.addEventListener("mousemove", onMouseMove, true);
```

- `src/content/social-posts.ts` — the post adapter and the Timeline Cursor.

```ts
// src/content/social-posts.ts:257-264
    rootForTarget(target, doc = document) {
      if (!isElement(target)) return null;
      const candidates = uniquePosts(doc, platform);
      const matches = candidates.filter((candidate) => candidate.root.contains(target));
      // oxlint-disable-next-line unicorn/no-array-sort -- fresh array; Chrome 106 lacks toSorted().
      matches.sort((left, right) => textLength(left.root) - textLength(right.root));
      return matches[0]?.root ?? null;
    },
```

```ts
// src/content/social-posts.ts:298-310
export function createTimelineCursor(
  adapter: SocialPostAdapter,
  doc: Document = document,
): TimelineCursor {
  let currentKey: string | null = null;
  let currentRoot: Element | null = null;

  const mark = (root: Element): void => {
    clearCursorMarker(currentRoot);
    root.setAttribute("data-lasso-cursor", "true");
    currentRoot = root;
    currentKey = adapter.identity(root);
  };
```

```ts
// src/content/social-posts.ts:348-353
    observePointer(target) {
      const root = adapter.rootForTarget(target, doc);
      if (!root) return null;
      mark(root);
      return root;
    },
```

- `uniquePosts` (lines 128-139) returns post roots that do not contain each
  other. It drops every root that sits inside another root. So if the current
  root contains the target, the full scan would return the same root, as long
  as the current root is still in the document.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A hook named `doc-lock` blocks comment and
  Markdown edits. If it blocks your `plans/README.md` edit, report the status
  in your final message instead.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run tests/content/social-posts.test.ts` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope**:

- `src/content/social-posts.ts` (`createTimelineCursor` only)
- `tests/content/social-posts.test.ts`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/content/non-x-main.tsx`.
- `uniquePosts`, `findPostRoot`, and `rootForTarget`. The slow path stays as
  it is. It still runs when the pointer enters a different post and on
  keyboard moves.
- `e2e/social-content.spec.ts` — another session has uncommitted edits there.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(social): skip the post scan for moves inside the current post`.

## Steps

### Step 1: Write the failing tests

In `tests/content/social-posts.test.ts`, in `describe("Timeline Cursor", ...)`,
reuse the fixture of the existing test
`"moves through visible posts without wrapping and lets pointer focus win"`.

1. **Same post, no rescan.** Create the adapter and wrap it:
   `const rootForTarget = vi.spyOn(adapter, "rootForTarget")`. Create the
   cursor. Pick two different elements inside the first post. Call
   `cursor.observePointer(first)` and then `cursor.observePointer(second)`.
   Expect both calls to return the same root. Expect `rootForTarget` to have
   been called 1 time.
2. **Same post, no attribute write.** After the first `observePointer`, spy on
   the root: `const write = vi.spyOn(root, "setAttribute")`. Call
   `observePointer(second)`. Expect `write` not to have been called.
3. **A removed root is not trusted.** After `observePointer(first)`, remove
   the root from the document, append it to a detached `div`, and call
   `observePointer(first)` again. Expect `rootForTarget` to have been called
   2 times in total.

**Verify**: `bunx vitest run tests/content/social-posts.test.ts` → tests 1
and 2 fail. Test 3 passes.

### Step 2: Add the fast path

In `src/content/social-posts.ts`, replace the body of `observePointer` with:

```ts
    observePointer(target) {
      if (
        currentRoot?.isConnected &&
        target instanceof Node &&
        currentRoot.contains(target)
      )
        return currentRoot;
      const root = adapter.rootForTarget(target, doc);
      if (!root) return null;
      if (root !== currentRoot) mark(root);
      return root;
    },
```

Check the parameter type of `observePointer` in the `TimelineCursor`
interface in the same file. If `target` is typed `EventTarget | null`, the
`instanceof Node` guard is needed as written. Let `bun run format` settle the
layout.

**Verify**: `bunx vitest run tests/content/social-posts.test.ts` → all pass,
including the existing test
`"rebinds the cursor marker to a recycled post with the same identity"`.

### Step 3: Run the full gates

**Verify**: `bun run typecheck`, `bun run lint`, `bun run format:check`, and
`bun run test` → all exit 0.

## Test plan

The three tests from step 1. Test 1 is the regression test. Test 3 pins the
case where the fast path must not apply.

## Done criteria

- [ ] `rg -n "currentRoot\?\.isConnected" src/content/social-posts.ts` returns 1 match
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- An existing Timeline Cursor test expects `observePointer` to re-mark a root
  that is already current.
- happy-dom does not implement `isConnected` and the tests cannot observe the
  removed-root case.
- A step's verification fails twice.

## Maintenance notes

- The first move into each new post still runs the full scan. If that remains
  visible in a profile, the next step is to resolve the root from the target
  upward and not from every link on the page.
- Known gap, not covered here: `src/content/non-x-main.tsx:146` disposes on
  `pagehide` and never re-installs when the page returns from the
  back/forward cache. The x.com entry handles that case at
  `src/content/main.tsx:390-392`.
