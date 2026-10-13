# Plan 001: A declined coach tip is answered from memory, not from the service worker

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/core/coach.ts tests/core/coach.test.ts`
> and `git status --short -- src/core/coach.ts tests/core/coach.test.ts`.
> If either shows a change, compare the "Current state" excerpts with the live
> code. A mismatch is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

Lasso is a Chrome MV3 extension. Its content script draws a small overlay on
every tweet on x.com. Each time the pointer enters a tweet, the overlay asks
the coach "may I show the first-hover tip?". In the extension, that question
is a `chrome.runtime.sendMessage` to the service worker plus a
`chrome.storage.local` read. The tip shows once per install, so nearly every
answer is "no". The result is one worker round trip per hovered tweet for the
life of the install. It keeps the service worker awake and fills the coach
command queue. After this plan, a tip that the worker declined is declined
from an in-memory set, with no message.

## Current state

- `src/core/coach.ts` — builds the `Coach` object. `coachWith(run)` wraps a
  transport `run`. Every command goes through one promise chain named `tail`.
- `src/content/app.tsx:65-77` — the caller. Do not change it. It is shown so
  that you understand the call rate:

```tsx
// src/content/app.tsx:65-77
  useEffect(() => {
    if ((!isHovered && !focused) || !coach) {
      setTip(null);
      return undefined;
    }
    let live = true;
    void coach.tryShowTip("first-hover").then((show) => {
      if (show && live) setTip(FIRST_HOVER_TIP);
    });
```

- The code you will change:

```ts
// src/core/coach.ts:45-58
function coachWith(run: RunCommand): Coach {
  let tail = Promise.resolve<unknown>(undefined);
  const command = (
    input: CoachCommand,
    fallback: CoachCommandResult,
  ): Promise<CoachCommandResult> => {
    const operation = (): Promise<CoachCommandResult> =>
      Promise.resolve()
        .then(() => run(input))
        .catch(() => fallback);
    const result = tail.then(operation, operation);
    tail = result.then(() => undefined);
    return result;
  };
```

```ts
// src/core/coach.ts:81-90
    async tryShowTip(tip, max = 1) {
      if (!isTipLimit(max)) return false;
      const input = { kind: "try-show-tip" as const, tip, max };
      if (!isCoachCommand(input)) return false;
      const result = await command(input, { kind: "try-show-tip", show: false });
      return result.kind === "try-show-tip" ? result.show : false;
    },
    async replayIntro() {
      await command({ kind: "replay-intro" }, { kind: "ok" });
    },
```

- Worker semantics (`src/core/coach-domain.ts:164-188`): `try-show-tip`
  answers `show: false` when hints have decayed or when the tip count reached
  `max`. It answers `show: true` and increments the count otherwise. Only
  `replay-intro` resets the counts.
- Transport failure: the `.catch(() => fallback)` above turns a failed message
  into the fallback object. A fallback is not a worker answer. It must not be
  remembered.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A repo hook named `doc-lock` blocks
  comment and Markdown edits. If it blocks your `plans/README.md` edit, report
  the status in your final message instead.
- Imports from `src/` use the `@/` alias, for example `@/core/coach`.
- Tests live in `tests/` and mirror `src/`. They use Vitest.

## Commands you will need

These commands come from `package.json` and `.github/workflows/ci.yml`. The
advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| One test file | `bunx vitest run tests/core/coach.test.ts` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope** (the only files you may modify):

- `src/core/coach.ts`
- `tests/core/coach.test.ts`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/content/app.tsx` and `src/ui/ActionBar.tsx` — the callers stay as they are.
- `src/core/coach-domain.ts` and `src/background/**` — worker semantics do not change.
- `src/content/non-x-main.tsx` — it has its own stub coach.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. Leave the change
in the working copy. If the operator asks for a commit, use the repo style,
for example `perf(coach): answer declined tips from memory`.

## Steps

### Step 1: Write the failing tests

Add three tests to the `describe("createCoach", ...)` block in
`tests/core/coach.test.ts`. Model them on the existing test named
`"uses semantic worker commands when extension messaging is available"`
(lines 38-52). That test replaces `globalThis.chrome` with a fake whose
`runtime.sendMessage` is a `vi.fn`, and restores it in `finally`. The worker
reply envelope is `{ ok: true, result: <CoachCommandResult> }`.

1. **Declined tip is asked once.** `sendMessage` resolves
   `{ ok: true, result: { kind: "try-show-tip", show: false } }`. Create one
   coach with `createCoach()`. Await `tryShowTip("first-hover")` twice. Expect
   both to resolve `false`. Expect `sendMessage` to have been called 1 time.
2. **A transport failure is not remembered.** `sendMessage` rejects on the
   first call and resolves `{ ok: true, result: { kind: "try-show-tip", show: true } }`
   on the second. Await `tryShowTip("first-hover")` twice. Expect `false` then
   `true`. Expect 2 calls.
3. **Replay clears the memory.** `sendMessage` answers `show: false` for a
   `try-show-tip` command and `{ kind: "ok" }` for `replay-intro`. Call
   `tryShowTip("first-hover")`, then `replayIntro()`, then
   `tryShowTip("first-hover")`. Expect 3 calls in total.

**Verify**: `bunx vitest run tests/core/coach.test.ts` → test 1 fails with
"called 2 times". Tests 2 and 3 pass, because the current code always sends.
If test 1 passes now, stop: the code already has the memory.

### Step 2: Remember declined tips in `coachWith`

In `src/core/coach.ts`, inside `coachWith`:

1. Add a set that holds declined tips: `const declined = new Set<string>();`.
   The key is `` `${tip}:${max}` ``.
2. Add one constant fallback object inside `coachWith`, so that you can detect
   it by identity:
   `const tipFallback: CoachCommandResult = { kind: "try-show-tip", show: false };`
3. Change `tryShowTip` to this shape:

```ts
    async tryShowTip(tip, max = 1) {
      if (!isTipLimit(max)) return false;
      const input = { kind: "try-show-tip" as const, tip, max };
      if (!isCoachCommand(input)) return false;
      const key = `${tip}:${max}`;
      if (declined.has(key)) return false;
      const result = await command(input, tipFallback);
      if (result.kind !== "try-show-tip") return false;
      if (!result.show && result !== tipFallback) declined.add(key);
      return result.show;
    },
```

4. In `replayIntro`, call `declined.clear()` after the command resolves.

**Verify**: `bunx vitest run tests/core/coach.test.ts` → all tests pass,
including the 3 new ones.

### Step 3: Run the full gates

**Verify**: `bun run typecheck` → exit 0. `bun run lint` → exit 0.
`bun run format:check` → exit 0. `bun run test` → all pass.

## Test plan

The three tests in step 1 are the whole test plan. Test 1 is the regression
test for this plan. Tests 2 and 3 pin the two cases where the memory must not
apply.

## Done criteria

- [ ] `bunx vitest run tests/core/coach.test.ts` exits 0 with 3 new tests
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only the in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- Test 1 passes before you change `src/core/coach.ts`.
- An existing test in `tests/core/coach.test.ts` or `tests/content/**` fails
  after step 2 and two fix attempts do not resolve it.
- The fix needs a change outside the in-scope files.

## Maintenance notes

- Accepted trade-off: the memory lives in one content-script context. If the
  user runs "Replay intro" on the Options page, an x.com tab that already
  declined a tip keeps declining it until that tab reloads.
- If a future tip can become eligible again without `replay-intro`, this
  memory must gain an expiry.
- A reviewer should check that a fallback result is never added to `declined`.
