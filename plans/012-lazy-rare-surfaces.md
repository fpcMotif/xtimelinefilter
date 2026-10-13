# Plan 012: The welcome card and the shortcuts sheet load on first use

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> This plan has a measured gate: if the bundle does not shrink enough, you
> revert and mark the plan REJECTED. If anything in "STOP conditions" occurs,
> stop and report. Do not improvise. When done, update the status row for
> this plan in `plans/README.md`, unless a reviewer dispatched you and said
> they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/content/app.tsx tests/content/app.test.tsx`
> and `git status --short -- src/content/app.tsx src/ui/ShortcutsSheet.tsx src/ui/WelcomeCard.tsx tests/content/app.test.tsx`.
> At planning time `src/ui/ShortcutsSheet.tsx` and `src/ui/WelcomeCard.tsx`
> had uncommitted edits from another session. If `git status --short` still
> lists them, STOP: a build would measure unfinished work.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none (blocked while `src/ui` has uncommitted edits)
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

Lasso's content script is parsed and compiled in every x.com tab. At the
planned commit its entry chunk and static imports total about 230 KB of
JavaScript. Two of the surfaces in it are almost never shown: the welcome
card shows once per install, and the shortcuts sheet shows when the user asks
for it. After this plan, both load through a dynamic import the first time
they open. The saving is an estimate, so this plan measures it and keeps the
change only if the entry chunk shrinks by at least 3 000 bytes.

## Current state

`src/content/app.tsx` — the top-level content UI.

```tsx
// src/content/app.tsx:15-23
import { ActionBar } from "@/ui/ActionBar";
import { FolderPicker } from "@/ui/FolderPicker";
import { UI_LAYER } from "@/ui/layers";
import { ListPicker } from "@/ui/ListPicker";
import { ShortcutsSheet } from "@/ui/ShortcutsSheet";
import { ToastHost } from "@/ui/Toast";
import { TweetOverlay } from "@/ui/TweetOverlay";
import { useSignalValue } from "@/ui/use-signal-value";
import { WelcomeCard } from "@/ui/WelcomeCard";
```

```tsx
// src/content/app.tsx:236-250
      {welcomeOpen && (
        <WelcomeCard
          onTrySelectMode={() => controller.trySelectMode()}
          onSkip={() => controller.skipWelcome()}
        />
      )}
      {shortcutsOpen && (
        <ShortcutsSheet
          keymap={keymap}
          platform={platform}
          onClose={() => {
            appState.shortcutsOpen.value = false;
          }}
        />
      )}
```

- The content script already uses one dynamic import, so the build supports
  it: `src/content/main.tsx:158` has
  `(await import("@/packages/membership-store/convex-client")).buildConvexMembershipStore`.
- ADR-0003 (`docs/adr/0003-ui-shadow-dom-preact.md`) says of component tests:
  "all assertions are async (`findBy`/`waitFor`)".
- The repo does not use `preact/compat`. Do not add `lazy` or `Suspense` from
  it. Use a small hook, shown in step 3.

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
| Build | `bun run build` | exit 0, writes `dist/` (ignored by git) |
| Entry chunk size | `wc -c dist/assets/src-content-main.tsx-*.js` | prints a byte count |
| Target tests | `bunx vitest run tests/content/app.test.tsx tests/content/main.test.tsx` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |
| End-to-end | `bun run e2e` | all pass |

## Scope

**In scope**:

- `src/content/app.tsx`
- `tests/content/app.test.tsx`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/ui/ShortcutsSheet.tsx` and `src/ui/WelcomeCard.tsx` — they keep their
  named exports.
- `ListPicker`, `FolderPicker`, `ActionBar`, `TweetOverlay`, and `ToastHost`.
  They stay static, because a delay when a picker opens is worse than the
  parse cost.
- `vite.config.ts` and `src/manifest.config.ts`.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(content): load the welcome card and shortcuts sheet on first use`.

## Steps

### Step 1: Record the baseline size

Run `bun run build`, then `wc -c dist/assets/src-content-main.tsx-*.js`.

**Verify**: one file matches. Record its byte count as BASELINE. If no file or
more than one file matches, list `dist/assets` and find the chunk whose name
starts with `src-content-main`. If you cannot identify it, STOP.

### Step 2: Make the tests async where needed

In `tests/content/app.test.tsx`, find every assertion on the welcome card and
the shortcuts sheet. Change each synchronous query (`getBy...`,
`queryBy...` used for presence) to an awaited `findBy...` or `waitFor`. Do not
change what the tests assert.

**Verify**: `bunx vitest run tests/content/app.test.tsx` → all pass. The
tests still pass before the source change, because `findBy` also accepts an
element that is present at once.

### Step 3: Load the two surfaces on first use

In `src/content/app.tsx`:

1. Delete the two static imports of `ShortcutsSheet` and `WelcomeCard`.
2. Add this hook above `App`:

```tsx
function useLoaded<T>(wanted: boolean, load: () => Promise<T>): T | null {
  const [loaded, setLoaded] = useState<T | null>(null);
  useEffect(() => {
    if (!wanted || loaded !== null) return undefined;
    let live = true;
    void load().then(
      (value) => {
        if (live) setLoaded(() => value);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [wanted, loaded, load]);
  return loaded;
}
```

3. Add two module-level loaders, so that their identity is stable:

```tsx
const loadWelcomeCard = () => import("@/ui/WelcomeCard").then((module) => module.WelcomeCard);
const loadShortcutsSheet = () =>
  import("@/ui/ShortcutsSheet").then((module) => module.ShortcutsSheet);
```

4. In `App`, after the `shortcutsOpen` line:

```tsx
  const WelcomeCard = useLoaded(welcomeOpen, loadWelcomeCard);
  const ShortcutsSheet = useLoaded(shortcutsOpen, loadShortcutsSheet);
```

5. Change the two render conditions to `{welcomeOpen && WelcomeCard && (`
   and `{shortcutsOpen && ShortcutsSheet && (`. The JSX inside stays the same.

**Verify**: `bunx vitest run tests/content/app.test.tsx tests/content/main.test.tsx`
→ all pass. `bun run typecheck` → exit 0.

### Step 4: Measure

Run `bun run build`, then `wc -c dist/assets/src-content-main.tsx-*.js`.
Record the byte count as AFTER.

**Verify**: `BASELINE - AFTER >= 3000`.

- If true, continue with step 5.
- If false, revert `src/content/app.tsx` and `tests/content/app.test.tsx` to
  their state before this plan, set the status row to
  `REJECTED (saved <n> bytes, below the 3000 byte gate)`, and stop.

### Step 5: Run the full gates

**Verify**: `bun run lint`, `bun run format:check`, `bun run test`, and
`bun run e2e` → all exit 0. `bun run e2e` proves that the dynamic chunks load
in the real extension. If `bun run e2e` cannot run in your environment, set
the status to `BLOCKED (e2e not run)` and report.

## Test plan

No new test. The existing welcome card and shortcuts sheet tests in
`tests/content/app.test.tsx` cover the behaviour once they await the surface.

## Done criteria

- [ ] `rg -n "^import .*(WelcomeCard|ShortcutsSheet)" src/content/app.tsx` returns no matches
- [ ] The final message states BASELINE and AFTER in bytes
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test`, `bun run e2e` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated with the bytes saved

## STOP conditions

Stop and report if:

- `git status --short -- src/ui/ShortcutsSheet.tsx src/ui/WelcomeCard.tsx`
  shows uncommitted edits.
- The excerpts in "Current state" do not match the live code.
- Another content module statically imports `WelcomeCard` or `ShortcutsSheet`
  (`rg -n "ui/(WelcomeCard|ShortcutsSheet)" src`). Then the dynamic import
  cannot move the code out of the entry chunk.
- The build fails after step 3 with an error about the dynamic import.
- A step's verification fails twice.

## Maintenance notes

- The first open of each surface now waits for one chunk fetch from the
  extension package. That fetch is local and takes a few milliseconds.
- Deferred: the content script also carries the StyleX CSS of the whole
  extension, about 23 KB, including Options-only rules (`vite.config.ts:24-40`
  and `src/ui/mount.tsx:7`). Splitting it per entry risks dropping a rule that
  a content surface needs, so it needs a class-by-class check first.
