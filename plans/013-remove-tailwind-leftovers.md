# Plan 013: The Tailwind leftovers and the unused signals dependency are removed

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/ui/mount.tsx src/ui/styles.css tests/ui/mount.test.tsx package.json bun.lock`
> and `git status --short` for the same paths. At planning time
> `src/ui/styles.css`, `package.json`, and `bun.lock` had uncommitted edits
> from another session. If `git status --short` still lists them, STOP: wait
> until that work is committed, then compare the excerpts below with the live
> code.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none (blocked while `src/ui/styles.css` and `package.json` have uncommitted edits)
- **Category**: tech-debt
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

The UI moved from Tailwind CSS to StyleX in commit `abc0e2f`. Three pieces of
the Tailwind setup remain. A helper in `src/ui/mount.tsx` scans the whole
stylesheet with a regular expression in every tab, looking for `@property`
rules that the build no longer emits. Three utility classes in
`src/ui/styles.css` have no user. The `@preact/signals` package is a declared
dependency that no file imports. Each piece misleads the next reader, and the
first one costs a little work in every x.com tab.

## Current state

- `src/ui/mount.tsx:13-29` — the leftover helper and its comment:

```ts
// Tailwind v4 declares its utility state vars (--tw-shadow, --tw-border-style,
// --tw-scale-*, …) with @property. ...
const twPropertyRules = shadowCss.match(/@property[^{]+\{[^}]*\}/g)?.join("") ?? "";
let twPropertiesInstalled = false;
function installTwProperties(): void {
  if (twPropertiesInstalled || !twPropertyRules || typeof document === "undefined") return;
  twPropertiesInstalled = true;
  const style = document.createElement("style");
  style.setAttribute("data-lasso-tw-properties", "");
  style.textContent = twPropertyRules;
  (document.head ?? document.documentElement).appendChild(style);
}
```

  It is called once, at `src/ui/mount.tsx:44`, as the first statement of
  `attachShadowRoot`:

```ts
export function attachShadowRoot(host: HTMLElement): { root: ShadowRoot; mount: HTMLElement } {
  installTwProperties();
  const root = host.attachShadow({ mode: "open" });
```

- `tests/ui/mount.test.tsx:56-110` — a
  `describe("installTwProperties (document-level @property mirror)", ...)`
  block with three tests of that helper.
- `src/ui/styles.css:209-229` — the unused classes:

```css
@layer utilities {
  .shadow-elevated {
    box-shadow: var(--shadow-elevated);
  }

  .shadow-pop {
    box-shadow: var(--shadow-pop);
  }

  .sr-only {
    ...
  }
}
```

  At planning time, `rg -n "shadow-elevated|shadow-pop|sr-only" src e2e tests`
  matched only this CSS file and two token definitions in
  `src/ui/tokens.stylex.ts` (`"var(--shadow-elevated)"`, `"var(--shadow-pop)"`).
  The tokens use the CSS variables, not the classes. The variables stay.
- `package.json:33-34`:

```json
    "@preact/signals": "^2.11.3",
    "@preact/signals-core": "^1.14.4",
```

  At planning time, `rg -n "from \"@preact/signals\"" src tests e2e scripts`
  returned no matches. Every file imports `@preact/signals-core`.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- A comment may be deleted only together with the code it describes. That is
  the case for the comment at `src/ui/mount.tsx:13-19`. Do not add comments.
  A hook named `doc-lock` blocks other comment edits and Markdown edits. If it
  blocks your `plans/README.md` edit, report the status in your final message
  instead.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Remove a dependency | `bun remove @preact/signals` | exit 0, updates `package.json` and `bun.lock` |
| Target tests | `bunx vitest run tests/ui` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |
| Build | `bun run build` | exit 0 |

## Scope

**In scope**:

- `src/ui/mount.tsx`
- `tests/ui/mount.test.tsx`
- `src/ui/styles.css` (the `@layer utilities` block at lines 209-229 only)
- `package.json`, `bun.lock`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- The first line of `src/ui/styles.css`,
  `@layer theme, base, components, utilities, stylex;`. Layer order affects
  the cascade. Leave it.
- `src/lib/utils.ts` (`cn`). Nine component files still call it.
- `src/ui/tokens.stylex.ts` and the `--shadow-*` variables.
- Every other dependency in `package.json`.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`chore(ui): remove Tailwind leftovers and the unused signals package`.

## Steps

### Step 1: Confirm that the build emits no `@property` rule

Run `bun run build`, then `rg -n "@property --" dist/assets`.

**Verify**: no matches. The text `@property[^{]+` can still appear in a
JavaScript file, because that is the regular expression of the helper itself.
A match on `@property --` is a real rule. If there is one, STOP: the helper
is still needed.

### Step 2: Remove the helper and its tests

1. In `src/ui/mount.tsx`, delete lines 13-29 (the comment, `twPropertyRules`,
   `twPropertiesInstalled`, and `installTwProperties`) and the call
   `installTwProperties();` in `attachShadowRoot`.
2. In `tests/ui/mount.test.tsx`, delete the whole
   `describe("installTwProperties ...")` block. Delete the helper and the
   fixture constant near lines 11-13 only if no remaining test uses them.

**Verify**: `rg -n "TwProperties|tw-properties" src tests` → no matches.
`bunx vitest run tests/ui` → all pass.

### Step 3: Remove the unused classes

1. Run `rg -n "shadow-elevated|shadow-pop|sr-only" src e2e tests`. Confirm
   that the only matches outside `src/ui/styles.css` are the two
   `var(--shadow-...)` strings in `src/ui/tokens.stylex.ts`. A match such as
   `className="sr-only"` or `"shadow-pop"` in a class list is a user. If one
   exists, keep that class and report it.
2. In `src/ui/styles.css`, delete the unused classes. If all three are unused,
   delete the whole `@layer utilities { ... }` block.

**Verify**: `bun run build` → exit 0.
`bunx vitest run tests/ui tests/options` → all pass.

### Step 4: Remove the unused dependency

1. Run
   `rg -n "@preact/signals[\"'/]" src tests e2e scripts convex tools vite.config.ts vitest.config.ts`
   and read each match. A match on `@preact/signals-core` does not count. If
   any file imports `@preact/signals` or `@preact/signals/...`, skip this step
   and report the file.
2. Run `bun remove @preact/signals`.

**Verify**: `rg -n "\"@preact/signals\"" package.json` → no matches.
`bun run typecheck` → exit 0. `bun run build` → exit 0.

### Step 5: Run the full gates

**Verify**: `bun run lint`, `bun run format:check`, and `bun run test` → all
exit 0.

## Test plan

No new test. The removed helper loses its three tests. The remaining tests in
`tests/ui/mount.test.tsx` cover `sharedStyleSheet`, `attachShadowRoot`, and
`createUiRoot`.

## Done criteria

- [ ] `rg -n "TwProperties|tw-properties" src tests` returns no matches
- [ ] `rg -n "\"@preact/signals\"" package.json` returns no matches
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test`, `bun run build` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- `git status --short` shows uncommitted edits in `src/ui/styles.css`,
  `package.json`, or `bun.lock` that you did not make.
- The excerpts in "Current state" do not match the live code.
- Step 1 finds a real `@property --...` rule in the build output.
- `bun remove` changes any dependency other than `@preact/signals` in
  `package.json`.
- A step's verification fails twice.

## Maintenance notes

- If StyleX later emits `@property` rules (for example for typed variables),
  they will not register inside a shadow root. The removed helper was the
  workaround for that. Restore the idea from git history at commit `eb38582`.
- `cn()` in `src/lib/utils.ts` is the last Tailwind-era helper. It only joins
  class strings. Replacing its nine call sites is a separate, mechanical task.
